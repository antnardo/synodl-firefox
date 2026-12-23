import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const root = `${import.meta.dirname}/../src`;
const syno = readFileSync(`${root}/syno.js`, "utf8")
    .replace("const SYNO_TIMEOUT_MS = 15000;", "const SYNO_TIMEOUT_MS = 150;")
    .replace("loginTimeout: 180,", "loginTimeout: 0.45,")
    .replace("const SYNO_WAIT_MIN_S = 30;", "const SYNO_WAIT_MIN_S = 0;")
    .replace("createTimeout: 120,", "createTimeout: 0.4,");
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

const base = { protocol: "https", host: "nas.local", port: 5001, username: "u", password: "p", deviceId: "", destinations: [], feedback: "banner", notify: true };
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

// Comme le vrai DSM : les connexions s'accumulent sans réponse, puis sont
// toutes validées au même instant, y compris celles qu'on a abandonnées.
const fileDsm = (apres) => {
    const file = { recues: 0 };
    const ouverte = new Promise((r) => setTimeout(r, apres));
    state.fetchImpl = async (url, init) => {
        if (!estLogin(init)) return okJson({ task_id: "t1" });
        file.recues += 1;
        const sid = `S${file.recues}`;
        return Promise.race([ouverte.then(() => okJson({ sid })), hang(init)]);
    };
    return file;
};
const avisDeLenteur = () => state.banners.filter((b) => b.title.includes("tarde"));

// 1. Connexion retenue puis validée : une seule demande, et l'envoi aboutit.
await cas("connexion retenue par DSM : une seule demande, l'envoi aboutit", async () => {
    const file = fileDsm(300);
    const r = await send(["https://example.org/a.iso"]);
    assert.equal(r[0].ok, true, "l'envoi doit aboutir");
    assert.equal(file.recues, 1, "la connexion n'est jamais relancée");
    const [entree] = store.log;
    assert.equal(entree.ok, true);
    assert.equal(entree.logins, 1, "une connexion aboutie");
    assert.ok(entree.loginMs >= 280 && entree.loginMs <= entree.ms, `attente notée : ${entree.loginMs} ms`);
    assert.deepEqual(store.pending, undefined, "aucun échec en attente");
    const [avis, ...autres] = avisDeLenteur();
    assert.ok(avis, "la bannière prévient que le NAS tarde");
    assert.equal(autres.length, 0, "une seule fois");
    assert.equal(avis.state, "pending");
    assert.equal(avis.autoClose, 0);
});

// 1 bis. Une connexion rapide ne dérange personne.
await cas("connexion rapide : aucun avis de lenteur", async () => {
    fileDsm(20);
    const r = await send(["https://example.org/a.iso"]);
    assert.equal(r[0].ok, true);
    await new Promise((res) => setTimeout(res, 200));
    assert.equal(avisDeLenteur().length, 0, "aucune bannière de lenteur");

    // La page de réglages n'a pas le garde-fou de la page de fond : un avis
    // resté armé y remplacerait « Connecté » par « le NAS tarde ».
    ctx.synoDropSession();
    let avis = 0;
    await ctx.synoGetInfo(base, { onSlow: () => { avis += 1; } });
    await new Promise((res) => setTimeout(res, 200));
    assert.equal(avis, 0, "l'avis est désarmé avec la connexion");
});

// 1 ter. Arrivé après l'avis, un second envoi est prévenu tout de suite.
await cas("envoi arrivé en cours d'attente : prévenu aussi", async () => {
    const file = fileDsm(350);
    const a = send(["https://example.org/a.iso"]);
    await new Promise((res) => setTimeout(res, 220));
    const b = send(["https://example.org/b.iso"]);
    const [ra, rb] = await Promise.all([a, b]);
    assert.ok(ra[0].ok && rb[0].ok);
    assert.equal(file.recues, 1, "la même connexion sert aux deux");
    assert.equal(new Set(avisDeLenteur().map((x) => x.id)).size, 2, "les deux sont prévenus");
});

// 2. Silence jusqu'au bout : message qui n'affirme rien.
await cas("connexion muette : le message n'affirme rien", async () => {
    state.fetchImpl = async (url, init) => hang(init);
    const r = await send(["https://example.org/a.iso", "https://example.org/b.iso"]);
    assert.equal(r[0].ok, false);
    const m = r[0].message;
    assert.ok(m.includes("pas ouvert de session"), `message: ${m}`);
    assert.ok(m.includes("trop occupé"), "il doit citer le NAS occupé");
    assert.ok(!m.includes("Vérifiez qu'il est allumé"), "plus d'affirmation");
    assert.ok(!m.includes("injoignable"), "plus d'affirmation");
    assert.ok(store.log[0].loginMs >= 430, `attente notée même en échec : ${store.log[0].loginMs} ms`);
    assert.ok(r[1].message.includes("abandonné"), "la série s'arrête : " + r[1].message);
    assert.equal(store.pending.length, 2, "les deux liens restent à portée de clic");
    assert.equal(badge.text, "2");
});

// 3. Annulation pendant l'attente : immédiate.
await cas("annulation pendant l'attente", async () => {
    state.fetchImpl = async (url, init) => hang(init);
    state.onBanner = (args) => {
        if (String(args[2]).includes("tarde")) {
            ctx.__onMessage({ type: "cancel", id: args[0] });
        }
    };
    const t0 = Date.now();
    const r = await send(["https://example.org/a.iso"]);
    const dt = Date.now() - t0;
    assert.equal(r[0].message, "Envoi annulé.");
    assert.ok(dt < 290, `doit couper sans attendre la fin du délai (${dt} ms)`);
    assert.deepEqual(store.pending, undefined, "une annulation n'est pas un échec à retenter");
});

// 4. Journal en panne après une création réussie : l'envoi reste réussi.
await cas("panne de journal après succès : l'envoi reste réussi", async () => {
    state.fetchImpl = async (url, init) => estLogin(init)
        ? okJson({ sid: "S1" }) : okJson({ task_id: "t1" });
    state.setFails = (o) => { if ("log" in o) throw new Error("quota dépassé"); };
    const r = await send(["https://example.org/a.iso"]);
    assert.equal(r.length, 1, "un seul résultat pour un seul lien");
    assert.equal(r[0].ok, true, "la panne de journal ne change pas le verdict");
    assert.ok(!state.banners.some((b) => b.state === "error"), "aucune bannière d'échec");
    assert.equal(badge.text, "", "aucune pastille");
});

// 5. Un mot de passe refusé ne se retente pas.
await cas("mot de passe refusé : aucune reprise", async () => {
    let logins = 0;
    state.fetchImpl = async (url, init) => {
        if (estLogin(init)) {
            logins += 1;
            return { ok: true, status: 200, json: async () => ({ success: false, error: { code: 400 } }) };
        }
        return okJson({ task_id: "t1" });
    };
    const r = await send(["https://example.org/a.iso"]);
    assert.equal(r[0].ok, false);
    assert.equal(logins, 1, "un refus est définitif : pas de second essai");
});

// 6. Création lente : jamais rejouée, et signalée comme peut-être créée.
await cas("création expirée : pas de reprise, doublon signalé", async () => {
    let creates = 0;
    state.fetchImpl = async (url, init) => {
        if (estLogin(init)) return okJson({ sid: "S1" });
        creates += 1;
        return hang(init);
    };
    const r = await send(["https://example.org/a.iso"]);
    assert.equal(r[0].ok, false);
    assert.equal(creates, 1, "une création ne se rejoue jamais");
    assert.ok(r[0].message.includes("Download Station"), r[0].message);
    assert.equal(store.pending[0].maybeCreated, true, "la ligne avertit du doublon");
});

clearInterval(keepAlive);
console.log(`\n${n} cas, tous au vert`);
