import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const root = `${import.meta.dirname}/../src`;
// Délais raccourcis en gardant leur rapport : API courte, création longue.
const syno = readFileSync(`${root}/syno.js`, "utf8")
    .replace("const SYNO_TIMEOUT_MS = 15000;", "const SYNO_TIMEOUT_MS = 150;")
    .replace("const SYNO_LOGIN_RETRY_TIMEOUT_MS = 30000;", "const SYNO_LOGIN_RETRY_TIMEOUT_MS = 300;")
    .replace("const SYNO_CREATE_TIMEOUT_MS = 120000;", "const SYNO_CREATE_TIMEOUT_MS = 900;");
const background = readFileSync(`${root}/background.js`, "utf8");

const keepAlive = setInterval(() => {}, 1000);
const store = {};
const state = { settings: null, fetchImpl: null, banners: [], notifications: [] };
const ctx = {
    console, URLSearchParams, AbortSignal, AbortController, setTimeout, clearTimeout, setInterval, clearInterval, Map, Set, Date, Math, JSON, String, Boolean, Array, Number,
    fetch: (...a) => state.fetchImpl(...a),
    browser: {
        storage: { local: {
            get: async (d) => { const o = {}; for (const k of Object.keys(d)) o[k] = k in store ? store[k] : (state.settings && k in state.settings ? state.settings[k] : d[k]); return o; },
            set: async (o) => { Object.assign(store, o); } }, onChanged: { addListener() {} } },
        contextMenus: { removeAll: async () => {}, create() {}, onClicked: { addListener() {} } },
        runtime: { onMessage: { addListener() {} }, onInstalled: { addListener() {} }, onStartup: { addListener() {} }, getURL: (p) => p, openOptionsPage() {}, getManifest: () => ({ version: "1.4.0" }) },
        permissions: { contains: async () => true },
        notifications: { create: async (o) => { state.notifications.push(o); } },
        scripting: { executeScript: async ({ args }) => { state.banners.push({ state: args[1], title: args[2], message: args[3] }); return [{}]; } },
    },
};
vm.createContext(ctx);
vm.runInContext(syno, ctx);
vm.runInContext(background, ctx);
await new Promise((r) => setTimeout(r, 10));

const base = { protocol: "https", host: "nas.local", port: 5001, username: "u", password: "p", deviceId: "", destinations: [], feedback: "banner", notify: true };
const okJson = (d = {}) => ({ ok: true, status: 200, json: async () => ({ success: true, data: d }) });
const bloque = (url, init) => new Promise((_, rej) => {
    if (init.signal.aborted) { rej(init.signal.reason); return; }
    init.signal.addEventListener("abort", () => rej(init.signal.reason));
});
const reset = () => { state.settings = { ...base }; state.banners = []; state.notifications = []; ctx.synoDropSession(); store.log = []; };

// 1. La connexion garde le délai court : un NAS muet est détecté vite.
reset();
state.fetchImpl = bloque;
let t0 = Date.now();
await assert.rejects(ctx.synoCreateTask(state.settings, "http://x/1"), (e) => {
    assert.match(e.message, /Pas de réponse de nas\.local:5001 à la connexion, deux essais en 0.45 s/);
    assert.ok(!/injoignable|allumé/.test(e.message), "plus d'affirmation sur l'état du NAS");
    assert.equal(e.transport, true, "un NAS muet fait renoncer à la série");
    return true;
});
let dt = Date.now() - t0;
assert.ok(dt >= 440 && dt < 900, `150 ms puis 300 ms attendus, mis ${dt} ms`);
console.log(`1. connexion muette : deux essais, échec en ${dt} ms, série abandonnée`);

// 2. La création garde le délai long : DSM a le temps de résoudre le lien.
reset();
state.fetchImpl = async (url, init) => {
    if (init.body.toString().includes("SYNO.API.Auth")) return okJson({ sid: "S" });
    return bloque(url, init);
};
t0 = Date.now();
await assert.rejects(ctx.synoCreateTask(state.settings, "http://x/2"), (e) => {
    assert.match(e.message, /Download Station n'a pas répondu en 0\.9 s/);
    assert.match(e.message, /La tâche a pu être créée/);
    assert.equal(e.transport, false, "une création lente ne fait pas renoncer à la série");
    return true;
});
dt = Date.now() - t0;
assert.ok(dt > 800, `délai long attendu, mis ${dt} ms`);
console.log(`2. création lente : échec en ${dt} ms, message « Download Station », série poursuivie`);

// 3. Une création lente n'abandonne plus les liens suivants.
reset();
let creates = 0;
state.fetchImpl = async (url, init) => {
    const body = init.body.toString();
    if (body.includes("SYNO.API.Auth")) return okJson({ sid: "S" });
    creates++;
    return creates === 1 ? bloque(url, init) : okJson();
};
const r = await ctx.sendUrls(["http://x/lent", "http://x/rapide", "http://x/aussi"], "video", 42);
assert.equal(creates, 3, "les trois liens sont tentés");
assert.equal(r[0].ok, false);
assert.ok(r[1].ok && r[2].ok, "les liens suivants aboutissent");
console.log("3. un lien lent ne condamne plus les suivants : 3 tentés, 2 réussis");

// 4. Le journal distingue les deux par la durée.
const log = await ctx.synoLogRead();
assert.equal(log.length, 3);
const lent = log.find((e) => e.url.includes("lent"));
assert.equal(lent.code, null);
assert.ok(lent.ms > 800, `durée du lent : ${lent.ms} ms`);
assert.match(lent.message, /Download Station n'a pas répondu/);
console.log(`4. journal : le lien lent sort à ${lent.ms} ms avec son message propre`);

// 5. Un NAS muet fait toujours renoncer à la série.
reset();
state.fetchImpl = bloque;
t0 = Date.now();
const r5 = await ctx.sendUrls(["http://x/1", "http://x/2", "http://x/3"], "", 42);
dt = Date.now() - t0;
assert.ok(dt < 800, `un seul couple d.essais attendu, mis ${dt} ms`);
assert.match(r5[1].message, /abandonné/);
console.log(`5. NAS muet : renoncement conservé (${dt} ms pour 3 liens)`);

clearInterval(keepAlive);
console.log("\nTous les tests de délais passent.");
