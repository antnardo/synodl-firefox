import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const root = `${import.meta.dirname}/../src`;
const syno = readFileSync(`${root}/syno.js`, "utf8")
    .replace("const SYNO_TIMEOUT_MS = 15000;", "const SYNO_TIMEOUT_MS = 150;")
    .replace("const SYNO_LOGIN_RETRY_TIMEOUT_MS = 30000;", "const SYNO_LOGIN_RETRY_TIMEOUT_MS = 300;")
    .replace("const SYNO_CREATE_TIMEOUT_MS = 120000;", "const SYNO_CREATE_TIMEOUT_MS = 400;");
const background = readFileSync(`${root}/background.js`, "utf8");

const keepAlive = setInterval(() => {}, 1000);
let store = {};
const badge = { text: "" };
const state = { fetchImpl: null, banners: [], setFails: null };
const ctx = {
    console, URLSearchParams, AbortSignal, AbortController, setTimeout, clearTimeout, setInterval, clearInterval,
    Map, Set, Date, Math, JSON, String, Boolean, Array, Number, Error, Promise,
    fetch: (...a) => state.fetchImpl(...a),
    browser: {
        storage: { local: {
            get: async (d) => { const o = {}; for (const k of Object.keys(d)) o[k] = k in store ? store[k] : d[k]; return o; },
            set: async (o) => { if (state.setFails) state.setFails(o); Object.assign(store, o); } },
            onChanged: { addListener() {} } },
        contextMenus: { removeAll: async () => {}, create() {}, onClicked: { addListener() {} } },
        runtime: { onMessage: { addListener(fn) { ctx.__onMessage = fn; } }, onInstalled: { addListener() {} }, onStartup: { addListener() {} }, getURL: (p) => p, openOptionsPage() {}, getManifest: () => ({ version: "1.5.0" }) },
        permissions: { contains: async () => true },
        notifications: { create: async () => {} },
        scripting: { executeScript: async ({ args }) => {
            state.banners.push({ id: args[0], state: args[1], title: args[2], msg: args[3], autoClose: args[4] });
            if (state.onBanner) state.onBanner(args);
            return [{}];
        } },
        action: { setBadgeText: async ({ text }) => { badge.text = text; },
            setBadgeBackgroundColor: async () => {}, setBadgeTextColor: async () => {} },
    },
};
vm.createContext(ctx);
vm.runInContext(syno, ctx);
vm.runInContext(background, ctx);
await new Promise((r) => setTimeout(r, 20));

const base = { protocol: "https", host: "nas.local", port: 5001, username: "compteDSM", password: "MotDePasseTresSecret42", deviceId: "", destinations: [], feedback: "banner", notify: true };
const okJson = (d = {}) => ({ ok: true, status: 200, json: async () => ({ success: true, data: d }) });
const hang = (init) => new Promise((_, reject) => {
    const fire = () => reject(init.signal.reason);
    if (init.signal.aborted) return fire();
    init.signal.addEventListener("abort", fire);
});
// Les requêtes sont des POST : l'API demandée est dans le corps.
const estLogin = (init) => Boolean(init && init.body && init.body.get
    && init.body.get("api") === "SYNO.API.Auth");
// La session DSM est de l'état de module : sans cela, le cas suivant
// hériterait du SID du précédent et sauterait la connexion.
const reset = () => { ctx.synoDropSession(); store = { ...base }; state.banners = []; state.setFails = null; state.onBanner = null; badge.text = ""; };
// Un onglet réel : les bannières ne sont posées que là.
const send = (urls, dest = "") => ctx.sendUrls(urls, dest, 7);

let n = 0;
const cas = async (nom, fn) => { reset(); await fn(); n += 1; console.log(`  ok  ${nom}`); };

// Un magnet bien plus long que la troncature du journal (180 caractères).
const LONG = "magnet:?xt=urn:btih:" + "a1b2c3d4e5".repeat(4) +
    "&dn=" + encodeURIComponent("Un.Film.Tres.Long.2026.MULTi.VFF.2160p.HDR.mkv") +
    "&tr=" + encodeURIComponent("https://tracker.example.org:443/announce") +
    "&tr=" + encodeURIComponent("https://tracker2.example.org:443/announce");
assert.ok(LONG.length > 180, `le lien d'essai doit dépasser 180 (${LONG.length})`);

const corps = (init) => decodeURIComponent(String(init.body));
const retry = (url, dest) => ctx.__onMessage({ type: "retry", url, destination: dest });

// 1. Un lien plus long que la troncature se retente en entier.
await cas("lien long : retenté en entier, destination conservée", async () => {
    let recu = null;
    state.fetchImpl = async (url, init) => {
        if (estLogin(init)) return okJson({ sid: "S1" });
        recu = corps(init);
        return hang(init);
    };
    await send([LONG], "video/Films");
    // L'échec est inscrit : le journal tronque, la liste non.
    assert.equal(store.log[0].url.length, 180, "le journal tronque à 180");
    assert.equal(store.pending.length, 1);
    assert.equal(store.pending[0].url, LONG, "la liste garde le lien entier");
    assert.equal(store.pending[0].destination, "video/Films");

    // La reprise repart du lien entier, vers la même destination.
    recu = null;
    state.fetchImpl = async (url, init) => {
        if (estLogin(init)) return okJson({ sid: "S1" });
        recu = corps(init);
        return okJson({ task_id: "t1" });
    };
    const r = await retry(LONG, "video/Films");
    assert.equal(r.ok, true);
    assert.ok(recu.includes(LONG), "le lien complet est réenvoyé");
    assert.ok(recu.includes("video/Films"), "la destination d'origine est gardée");
});

// 2. Une reprise réussie retire la ligne.
await cas("reprise réussie : la ligne quitte la liste", async () => {
    state.fetchImpl = async (url, init) => estLogin(init)
        ? okJson({ sid: "S1" }) : hang(init);
    await send(["https://example.org/a.iso"], "video");
    assert.equal(store.pending.length, 1);
    assert.equal(badge.text, "1");

    state.fetchImpl = async (url, init) => estLogin(init)
        ? okJson({ sid: "S1" }) : okJson({ task_id: "t1" });
    const r = await retry("https://example.org/a.iso", "video");
    assert.equal(r.ok, true);
    assert.equal(store.pending.length, 0, "la ligne disparaît");
    assert.equal(badge.text, "", "la pastille s'éteint");
});

// 3. Un nouvel échec met la ligne à jour, sans en ajouter une.
await cas("nouvel échec : la ligne est mise à jour, pas dupliquée", async () => {
    state.fetchImpl = async (url, init) => estLogin(init)
        ? okJson({ sid: "S1" })
        : { ok: true, status: 200, json: async () => ({ success: false, error: { code: 401 } }) };
    await send(["https://example.org/a.iso"], "video");
    assert.equal(store.pending.length, 1);
    assert.equal(store.pending[0].code, 401);
    const premier = store.pending[0].t;

    await new Promise((r) => setTimeout(r, 5));
    state.fetchImpl = async (url, init) => estLogin(init)
        ? okJson({ sid: "S1" })
        : { ok: true, status: 200, json: async () => ({ success: false, error: { code: 403 } }) };
    const r = await retry("https://example.org/a.iso", "video");
    assert.equal(r.ok, false);
    assert.equal(store.pending.length, 1, "toujours une seule ligne");
    assert.equal(store.pending[0].code, 403, "la raison est à jour");
    assert.ok(store.pending[0].t > premier, "l'heure est à jour");
    assert.equal(badge.text, "1", "la pastille ne double pas");
});

// 4. Même lien, deux destinations : deux lignes distinctes.
await cas("même lien vers deux destinations : deux lignes", async () => {
    state.fetchImpl = async (url, init) => estLogin(init)
        ? okJson({ sid: "S1" })
        : { ok: true, status: 200, json: async () => ({ success: false, error: { code: 403 } }) };
    await send(["https://example.org/a.iso"], "video");
    await send(["https://example.org/a.iso"], "anims");
    assert.equal(store.pending.length, 2, "la destination fait partie de l'identité");
});

// 5. Double clic sur « Retenter » : un seul envoi.
await cas("double clic : un seul envoi part", async () => {
    let creates = 0;
    state.fetchImpl = async (url, init) => estLogin(init)
        ? okJson({ sid: "S1" }) : hang(init);
    await send(["https://example.org/a.iso"], "video");

    let debloque;
    const attente = new Promise((r) => { debloque = r; });
    state.fetchImpl = async (url, init) => {
        if (estLogin(init)) return okJson({ sid: "S1" });
        creates += 1;
        await attente;
        return okJson({ task_id: "t1" });
    };
    const premier = retry("https://example.org/a.iso", "video");
    const second = await retry("https://example.org/a.iso", "video");
    assert.equal(second.busy, true, "le second clic est refusé");
    debloque();
    const r = await premier;
    assert.equal(r.ok, true);
    assert.equal(creates, 1, "une seule création est partie");
});

// 6. Popup fermé pendant la reprise : le travail va au bout.
await cas("popup fermé : la reprise aboutit quand même", async () => {
    state.fetchImpl = async (url, init) => estLogin(init)
        ? okJson({ sid: "S1" }) : hang(init);
    await send(["https://example.org/a.iso"], "video");
    assert.equal(store.pending.length, 1);

    let debloque;
    const attente = new Promise((r) => { debloque = r; });
    state.fetchImpl = async (url, init) => {
        if (estLogin(init)) return okJson({ sid: "S1" });
        await attente;
        return okJson({ task_id: "t1" });
    };
    // Le popup se ferme : personne n'attend plus la réponse.
    retry("https://example.org/a.iso", "video").catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    debloque();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(store.pending.length, 0, "le fond a terminé seul");
    assert.equal(badge.text, "", "et éteint la pastille");
});

// 7. La liste reste bornée.
await cas("liste bornée à 50 lignes", async () => {
    for (let i = 0; i < 55; i += 1) {
        await ctx.synoPendingAdd({ url: `https://example.org/${i}.iso`, destination: "", message: "x" });
    }
    assert.equal(store.pending.length, 50, "les plus anciennes tombent");
    assert.equal(store.pending[0].url, "https://example.org/5.iso");
});

// 8. Aucun identifiant dans la liste.
await cas("aucun identifiant dans la liste des échecs", async () => {
    state.fetchImpl = async (url, init) => hang(init);
    await send(["https://example.org/a.iso"], "video");
    const brut = JSON.stringify(store.pending);
    assert.ok(!brut.includes(base.password), "pas de mot de passe");
    assert.ok(!brut.includes(base.username), "pas de compte");
});

clearInterval(keepAlive);
console.log(`\n${n} cas, tous au vert`);
