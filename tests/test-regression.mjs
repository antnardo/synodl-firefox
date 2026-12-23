import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const root = `${import.meta.dirname}/../src`;
const syno = readFileSync(`${root}/syno.js`, "utf8").replace(
    "const SYNO_TIMEOUT_MS = 15000;", "const SYNO_TIMEOUT_MS = 200;")
    .replace("loginTimeout: 180,", "loginTimeout: 0.6,")
    .replace("const SYNO_WAIT_MIN_S = 30;", "const SYNO_WAIT_MIN_S = 0;");
const background = readFileSync(`${root}/background.js`, "utf8");

const keepAlive = setInterval(() => {}, 1000);
const store = {};
const state = { settings: null, fetchImpl: null, banners: [], notifications: [] };
const ctx = {
    console, URLSearchParams, AbortSignal, AbortController, setTimeout, clearTimeout, setInterval, clearInterval, Map, Set, Date, Math, JSON,
    fetch: (...a) => state.fetchImpl(...a),
    browser: {
        storage: {
            local: {
                get: async (d) => { const o = {}; for (const k of Object.keys(d)) o[k] = k in store ? store[k] : (state.settings && k in state.settings ? state.settings[k] : d[k]); return o; },
                set: async (o) => { Object.assign(store, o); },
            },
            onChanged: { addListener() {} },
        },
        contextMenus: { removeAll: async () => {}, create() {}, onClicked: { addListener() {} } },
        runtime: { onMessage: { addListener(fn) { ctx.__onMessage = fn; } }, onInstalled: { addListener() {} }, onStartup: { addListener() {} }, getURL: (p) => p, openOptionsPage() {}, getManifest: () => ({ version: "1.4.0" }) },
        permissions: { contains: async () => true },
        notifications: { create: async (o) => { state.notifications.push(o); } },
        scripting: { executeScript: async ({ args }) => { state.banners.push({ id: args[0], state: args[1], title: args[2], message: args[3] }); return [{}]; } },
    },
};
vm.createContext(ctx);
vm.runInContext(syno, ctx);
vm.runInContext(background, ctx);
await new Promise((r) => setTimeout(r, 10));

const base = { protocol: "https", host: "nas.local", port: 5001, username: "u", password: "p", deviceId: "", destinations: [], feedback: "banner", notify: true };
const okJson = (d = {}) => ({ ok: true, status: 200, json: async () => ({ success: true, data: d }) });
const hanging = (url, init) => new Promise((_, rej) => {
    if (init.signal.aborted) { rej(init.signal.reason); return; }
    init.signal.addEventListener("abort", () => rej(init.signal.reason));
});
const reset = () => { state.settings = { ...base }; state.banners = []; state.notifications = []; ctx.synoDropSession(); store.log = []; };

// A. Chemin normal : bannière pending → ok (inchangé).
reset();
state.fetchImpl = async (u, i) => i.body.toString().includes("SYNO.API.Auth") ? okJson({ sid: "S" }) : okJson();
let r = await ctx.sendUrls(["http://host/film.mkv"], "video/Films", 42);
assert.ok(r.every((x) => x.ok));
assert.deepEqual([state.banners[0].state, state.banners[1].state], ["pending", "ok"]);
console.log("A. chemin normal : pending → ok");

// B. NAS injoignable, 3 liens : un seul délai, bannière d'erreur.
reset();
state.fetchImpl = hanging;
let t0 = Date.now();
r = await ctx.sendUrls(["http://x/1", "http://x/2", "http://x/3"], "", 42);
const dt = Date.now() - t0;
assert.ok(dt < 1100, `une seule attente pour 3 liens, pas trois, mis ${dt} ms`);
assert.match(r[1].message, /abandonné/);
// L'avis de lenteur s'intercale : c'est la dernière qui compte.
assert.equal(state.banners[state.banners.length - 1].state, "error");
console.log(`B. renoncement après le premier échec de transport (${dt} ms)`);

// C. Annulation par la croix : silence conservé.
reset();
state.fetchImpl = hanging;
const p = ctx.sendUrls(["http://x/1", "http://x/2"], "", 42);
await new Promise((res) => setTimeout(res, 20));
await ctx.__onMessage({ type: "cancel", id: state.banners[0].id });
await p;
assert.equal(state.banners.length, 1, "aucune carte d'erreur après annulation");
assert.equal(state.notifications.length, 0);
console.log("C. annulation par la croix : toujours silencieuse");

// D. Erreur DSM : la série continue.
reset();
let creates = 0;
state.fetchImpl = async (u, i) => {
    if (i.body.toString().includes("SYNO.API.Auth")) return okJson({ sid: "S" });
    creates++;
    return { ok: true, status: 200, json: async () => ({ success: false, error: { code: 403 } }) };
};
await ctx.sendUrls(["http://x/1", "http://x/2"], "absent", 42);
assert.equal(creates, 2, "une erreur DSM n'interrompt pas la série");
console.log("D. erreur DSM : la série continue");

// E. Réglage « notification » et « aucun » inchangés.
reset(); state.settings.feedback = "notification"; state.fetchImpl = hanging;
await ctx.sendUrls(["http://x/1"], "", 42);
assert.equal(state.banners.length, 0); assert.equal(state.notifications.length, 1);
reset(); state.settings.feedback = "none"; state.fetchImpl = hanging;
await ctx.sendUrls(["http://x/1"], "", 42);
assert.equal(state.banners.length, 1); assert.equal(state.banners[0].state, "error");
console.log("E. réglages de confirmation inchangés");

// F. Un refus avant envoi est journalisé (permission d'hôte absente).
reset();
ctx.browser.permissions.contains = async () => false;
ctx.browser.runtime.openOptionsPage = () => {};
await ctx.sendUrls(["http://x/9"], "", 42);
const log = await ctx.synoLogRead();
assert.equal(log.length, 1);
assert.equal(log[0].ok, false);
assert.match(log[0].message, /autorisation/);
ctx.browser.permissions.contains = async () => true;
console.log("F. refus avant envoi journalisé");

clearInterval(keepAlive);
console.log("\nAucune régression.");
