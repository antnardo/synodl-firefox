import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

// Les deux attentes réglables. Ici les vraies constantes sont gardées : un
// faux `AbortSignal.timeout` note la durée demandée et expire tout de suite.
const root = `${import.meta.dirname}/../src`;
const keepAlive = setInterval(() => {}, 1000);
const okJson = (data = {}) => ({ ok: true, status: 200, json: async () => ({ success: true, data }) });
const estLogin = (init) => init.body.get("api") === "SYNO.API.Auth";
const muet = (url, init) => new Promise((_, rej) => {
    const fin = () => rej(init.signal.reason);
    if (init.signal.aborted) return fin();
    init.signal.addEventListener("abort", fin);
});

const etat = { local: {}, delais: [], fetchImpl: muet };

/** Un champ de formulaire réduit à ce que la page de réglages en fait. */
function element() {
    return {
        value: "", textContent: "", className: "", hidden: false, children: [],
        addEventListener(type, fn) { this[`on_${type}`] = fn; },
        append() {}, appendChild() {}, replaceChildren() {}, setAttribute() {},
        classList: { add() {}, remove() {}, toggle() {} },
    };
}

function contexte(scripts, document = undefined) {
    const ctx = {
        console, URLSearchParams, AbortController, setTimeout, clearTimeout, setInterval, clearInterval,
        AbortSignal: {
            any: (s) => AbortSignal.any(s),
            timeout: (ms) => { etat.delais.push(ms); return AbortSignal.timeout(10); },
        },
        document, navigator: { clipboard: { writeText: async () => {} } },
        fetch: (...a) => etat.fetchImpl(...a),
        browser: {
            storage: {
                local: {
                    get: async (d) => Object.fromEntries(Object.keys(d).map((k) => [k, k in etat.local ? etat.local[k] : d[k]])),
                    set: async (o) => { Object.assign(etat.local, o); },
                },
                onChanged: { addListener() {} },
            },
            contextMenus: { removeAll: async () => {}, create() {}, onClicked: { addListener() {} } },
            runtime: {
                onMessage: { addListener() {} }, onInstalled: { addListener() {} }, onStartup: { addListener() {} },
                getURL: (p) => p, openOptionsPage() {}, getManifest: () => ({ version: "0" }), getPlatformInfo: async () => ({}),
            },
            permissions: { contains: async () => true, request: async () => true },
            notifications: { create: async () => {} },
            scripting: { executeScript: async () => [{}] },
        },
    };
    vm.createContext(ctx);
    for (const f of scripts) vm.runInContext(readFileSync(`${root}/${f}`, "utf8"), ctx);
    return ctx;
}

const base = { protocol: "https", host: "nas.local", port: 5001, username: "u", password: "p", feedback: "none" };
const raz = (reglages = {}) => { etat.local = { ...base, ...reglages }; etat.delais = []; etat.fetchImpl = muet; };
const envoie = async () => {
    const ctx = contexte(["syno.js", "background.js"]);
    await new Promise((r) => setTimeout(r, 10));
    return { ctx, r: (await ctx.sendUrls(["https://example.org/a.iso"], "", null))[0] };
};

let n = 0;
async function cas(nom, corps) { await corps(); n += 1; console.log(`  ok  ${nom}`); }

await cas("sans réglage : une seule demande, de 180 s", async () => {
    raz();
    const { r } = await envoie();
    assert.deepEqual(etat.delais, [180000]);
    assert.match(r.message, /pas ouvert de session en 180 s/);
});

await cas("connexion réglée : la demande attend la durée voulue", async () => {
    raz({ loginTimeout: 240 });
    const { r } = await envoie();
    assert.deepEqual(etat.delais, [240000]);
    assert.match(r.message, /pas ouvert de session en 240 s/, "le message annonce la durée réglée");
});

await cas("création réglée : la durée demandée, et le bon message", async () => {
    raz({ createTimeout: 200 });
    etat.fetchImpl = async (url, init) => (estLogin(init) ? okJson({ sid: "S" }) : muet(url, init));
    const { r } = await envoie();
    assert.deepEqual(etat.delais, [180000, 200000]);
    assert.match(r.message, /Download Station n'a pas répondu en 200 s/);
});

await cas("deux attentes de même durée ne se confondent pas", async () => {
    raz({ loginTimeout: 60, createTimeout: 60 });
    const { r } = await envoie();
    assert.match(r.message, /pas ouvert de session/, "c'est la connexion qui a expiré");
});

await cas("un changement vaut dès l'envoi suivant, sans recharger", async () => {
    raz();
    const { ctx } = await envoie();
    etat.local.loginTimeout = 120;
    etat.delais = [];
    await ctx.sendUrls(["https://example.org/b.iso"], "", null);
    assert.deepEqual(etat.delais, [120000]);
});

await cas("valeurs absurdes : ramenées dans les bornes ou au défaut", async () => {
    const ctx = contexte(["syno.js"]);
    for (const [saisi, attendu] of [["", 180], ["abc", 180], [0, 180], [-5, 180], [null, 180], [5, 30], [30, 30], [90, 90], ["90", 90], [290, 290], [300, 290], [9999, 290]]) {
        assert.equal(ctx.synoWaitSeconds("loginTimeout", saisi), attendu, `saisi : ${saisi}`);
    }
});

await cas("page de réglages : affiche, corrige et enregistre", async () => {
    raz({ loginTimeout: 90 });
    const champs = {};
    const document = {
        getElementById: (id) => (champs[id] ??= element()),
        createElement: element, createTextNode: element, addEventListener() {},
    };
    contexte(["syno.js", "options.js"], document);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(champs["login-timeout"].value, 90, "la valeur enregistrée est affichée");
    assert.equal(champs["create-timeout"].value, 120, "à défaut, la valeur par défaut");

    champs["login-timeout"].value = "1000";
    champs["create-timeout"].value = "";
    await champs.save.on_click();
    assert.equal(etat.local.loginTimeout, 290);
    assert.equal(champs["login-timeout"].value, 290, "le champ montre la valeur retenue");
    assert.equal(etat.local.createTimeout, 120, "un champ vide reprend le défaut");
});

console.log(`\n${n} cas, tous au vert`);
clearInterval(keepAlive);
