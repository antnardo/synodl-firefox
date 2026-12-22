import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const root = `${import.meta.dirname}/../src`;
const syno = readFileSync(`${root}/syno.js`, "utf8")
    .replace("const SYNO_TIMEOUT_MS = 15000;", "const SYNO_TIMEOUT_MS = 150;")
    .replace("const SYNO_LOGIN_RETRY_TIMEOUT_MS = 30000;", "const SYNO_LOGIN_RETRY_TIMEOUT_MS = 300;")
    .replace("const SYNO_CREATE_TIMEOUT_MS = 120000;", "const SYNO_CREATE_TIMEOUT_MS = 400;");
const background = readFileSync(`${root}/background.js`, "utf8")
    .replace("const HEARTBEAT_MS = 20000;", "const HEARTBEAT_MS = 15;");

const keepAlive = setInterval(() => {}, 1000);
const base = { protocol: "https", host: "nas.local", port: 5001, username: "u", password: "p", deviceId: "", destinations: [], feedback: "banner", notify: true };

// `local` survit à tout ; `session` survit au déchargement de la page
// d'événements mais pas à la fermeture du navigateur ; le contexte vm, lui,
// est la vie du script : en refaire un, c'est simuler un déchargement.
let local = { ...base };
let session = {};
const etat = { fetchImpl: null, banners: [], logins: 0, creates: 0, battements: 0 };

function nouvelleVie() {
    const ctx = {
        console, URLSearchParams, AbortSignal, AbortController, setTimeout, clearTimeout, setInterval, clearInterval,
        Map, Set, Date, Math, JSON, String, Boolean, Array, Number, Error, Promise, Object,
        fetch: (...a) => etat.fetchImpl(...a),
        browser: {
            storage: {
                local: {
                    get: async (d) => { const o = {}; for (const k of Object.keys(d)) o[k] = k in local ? local[k] : d[k]; return o; },
                    set: async (o) => { Object.assign(local, o); } },
                session: {
                    get: async (d) => { const o = {}; for (const k of Object.keys(d)) o[k] = k in session ? session[k] : d[k]; return o; },
                    set: async (o) => { Object.assign(session, o); },
                    remove: async (k) => { delete session[k]; } },
                onChanged: { addListener(fn) { ctx.__onStorage = fn; } } },
            contextMenus: { removeAll: async () => {}, create() {}, onClicked: { addListener() {} } },
            runtime: { onMessage: { addListener(fn) { ctx.__onMessage = fn; } }, onInstalled: { addListener() {} }, onStartup: { addListener() {} }, getURL: (p) => p, openOptionsPage() {}, getManifest: () => ({ version: "1.5.0" }),
                getPlatformInfo: async () => { etat.battements += 1; return { os: "mac" }; } },
            permissions: { contains: async () => true },
            notifications: { create: async () => {} },
            scripting: { executeScript: async ({ args }) => { etat.banners.push({ id: args[0], state: args[1], title: args[2] }); return [{}]; } },
            action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setBadgeTextColor: async () => {} },
        },
    };
    vm.createContext(ctx);
    vm.runInContext(syno, ctx);
    vm.runInContext(background, ctx);
    return ctx;
}

const estLogin = (init) => Boolean(init && init.body && init.body.get && init.body.get("api") === "SYNO.API.Auth");
const okJson = (d = {}) => ({ ok: true, status: 200, json: async () => ({ success: true, data: d }) });
const koJson = (code) => ({ ok: true, status: 200, json: async () => ({ success: false, error: { code } }) });
const normal = async (url, init) => {
    if (estLogin(init)) { etat.logins += 1; return okJson({ sid: `S${etat.logins}` }); }
    etat.creates += 1; return okJson({ task_id: "t" });
};
const reset = () => { local = { ...base }; session = {}; etat.banners = []; etat.logins = 0; etat.creates = 0; etat.battements = 0; etat.fetchImpl = normal; };

let n = 0;
const cas = async (nom, fn) => { reset(); await fn(); n += 1; console.log(`  ok  ${nom}`); };

// 1. La page d'événements est déchargée : la session doit survivre.
await cas("page déchargée puis rechargée : aucune reconnexion", async () => {
    let ctx = nouvelleVie();
    await new Promise((r) => setTimeout(r, 15));
    await ctx.sendUrls(["https://example.org/a.iso"], "", 7);
    assert.equal(etat.logins, 1, "première vie : une connexion");
    assert.ok(session.session, "le SID est gardé hors de la page");

    // Firefox décharge la page ; un nouveau contexte la remplace.
    ctx = nouvelleVie();
    await new Promise((r) => setTimeout(r, 15));
    await ctx.sendUrls(["https://example.org/b.iso"], "", 7);
    assert.equal(etat.logins, 1, "seconde vie : la session est reprise, pas rouverte");
    assert.equal(etat.creates, 2, "les deux envois ont bien eu lieu");
    assert.equal(local.log[local.log.length - 1].logins, 0, "le journal le confirme : connexions 0 au second envoi");
});

// 2. Un SID périmé se renouvelle quand même.
await cas("SID périmé : renouvelé en une reprise", async () => {
    // Une première vie fabrique une vraie session, clé comprise.
    let ctx = nouvelleVie();
    await new Promise((r) => setTimeout(r, 15));
    await ctx.sendUrls(["https://example.org/a.iso"], "", 7);
    assert.equal(etat.logins, 1);

    // DSM a invalidé ce SID entre-temps ; la page est rechargée.
    session.session = { ...session.session, sid: "PERIME" };
    ctx = nouvelleVie();
    await new Promise((r) => setTimeout(r, 15));
    let vus = 0;
    etat.fetchImpl = async (url, init) => {
        if (estLogin(init)) { etat.logins += 1; return okJson({ sid: "FRAIS" }); }
        vus += 1;
        if (init.body.get("_sid") === "PERIME") {
            return { ok: true, status: 200, json: async () => ({ success: false, error: { code: 107 } }) };
        }
        return okJson({ task_id: "t" });
    };
    const r = await ctx.sendUrls(["https://example.org/b.iso"], "", 7);
    assert.equal(r[0].ok, true, "l'envoi aboutit malgré le SID périmé");
    assert.equal(etat.logins, 2, "une seule reconnexion, après le refus 107");
    assert.equal(vus, 2, "la création est rejouée avec le SID frais");
    assert.equal(session.session.sid, "FRAIS", "le SID frais est gardé");
});

// 3. Deux envois simultanés sans session : une seule connexion.
await cas("deux envois simultanés : une seule connexion", async () => {
    const ctx = nouvelleVie();
    await new Promise((r) => setTimeout(r, 15));
    let debloque;
    const lente = new Promise((r) => { debloque = r; });
    etat.fetchImpl = async (url, init) => {
        if (estLogin(init)) { etat.logins += 1; await lente; return okJson({ sid: "S" }); }
        etat.creates += 1; return okJson({ task_id: "t" });
    };
    const a = ctx.sendUrls(["https://example.org/a.iso"], "", 7);
    const b = ctx.sendUrls(["https://example.org/b.iso"], "", 8);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(etat.logins, 1, "une connexion partagée, pas deux");
    debloque();
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(ra[0].ok, true);
    assert.equal(rb[0].ok, true);
    assert.equal(etat.logins, 1, "toujours une seule");
    assert.equal(etat.creates, 2);
});

// 4. Annuler l'un des deux ne tue pas la connexion de l'autre.
await cas("annulation de l'un : l'autre aboutit quand même", async () => {
    const ctx = nouvelleVie();
    await new Promise((r) => setTimeout(r, 15));
    let debloque;
    const lente = new Promise((r) => { debloque = r; });
    etat.fetchImpl = async (url, init) => {
        if (estLogin(init)) { etat.logins += 1; await lente; return okJson({ sid: "S" }); }
        etat.creates += 1; return okJson({ task_id: "t" });
    };
    const a = ctx.sendUrls(["https://example.org/a.iso"], "", 7);
    await new Promise((r) => setTimeout(r, 10));
    const idA = etat.banners[etat.banners.length - 1].id;
    const b = ctx.sendUrls(["https://example.org/b.iso"], "", 8);
    await new Promise((r) => setTimeout(r, 10));

    await ctx.__onMessage({ type: "cancel", id: idA });
    const ra = await a;
    assert.equal(ra[0].ok, false, "l'envoi annulé rend la main tout de suite");
    assert.equal(ra[0].message, "Envoi annulé.");
    assert.equal(etat.creates, 0, "rien n'est encore parti");

    debloque();
    const rb = await b;
    assert.equal(rb[0].ok, true, "l'autre envoi survit à l'annulation du premier");
    assert.equal(etat.creates, 1);
    assert.equal(etat.logins, 1);
});

// 5. Changer d'identifiants efface la session.
await cas("changement d'identifiants : session effacée", async () => {
    const ctx = nouvelleVie();
    await new Promise((r) => setTimeout(r, 15));
    await ctx.sendUrls(["https://example.org/a.iso"], "", 7);
    assert.ok(session.session, "session en place");

    await ctx.__onStorage({ password: { newValue: "autre" } }, "local");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(session.session, undefined, "le SID ne survit pas au changement");

    await ctx.sendUrls(["https://example.org/b.iso"], "", 7);
    assert.equal(etat.logins, 2, "une nouvelle connexion est ouverte");
});

// 6. Le second essai est plus patient que le premier.
await cas("second essai plus patient que le premier", async () => {
    const ctx = nouvelleVie();
    await new Promise((r) => setTimeout(r, 15));
    const duree = [];
    etat.fetchImpl = async (url, init) => {
        if (!estLogin(init)) return okJson({ task_id: "t" });
        const t0 = Date.now();
        return new Promise((_, rej) => {
            const fire = () => { duree.push(Date.now() - t0); rej(init.signal.reason); };
            if (init.signal.aborted) return fire();
            init.signal.addEventListener("abort", fire);
        });
    };
    const r = await ctx.sendUrls(["https://example.org/a.iso"], "", 7);
    assert.equal(r[0].ok, false);
    assert.equal(duree.length, 2, "deux essais");
    assert.ok(duree[0] >= 130 && duree[0] < 260, `premier essai court : ${duree[0]} ms`);
    assert.ok(duree[1] >= 280, `second essai plus long : ${duree[1]} ms`);
    assert.match(r[0].message, /deux essais en 0\.45 s/, r[0].message);
});

// 7. Tous ceux qui attendent la connexion partagée sont prévenus.
await cas("reprise annoncée aux deux envois, pas au seul premier", async () => {
    const ctx = nouvelleVie();
    await new Promise((r) => setTimeout(r, 15));
    let essais = 0;
    etat.fetchImpl = async (url, init) => {
        if (!estLogin(init)) return okJson({ task_id: "t" });
        essais += 1;
        if (essais === 1) {
            return new Promise((_, rej) => {
                const fire = () => rej(init.signal.reason);
                if (init.signal.aborted) return fire();
                init.signal.addEventListener("abort", fire);
            });
        }
        return okJson({ sid: "S" });
    };
    const a = ctx.sendUrls(["https://example.org/a.iso"], "", 7);
    const b = ctx.sendUrls(["https://example.org/b.iso"], "", 8);
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(ra[0].ok, true);
    assert.equal(rb[0].ok, true);
    assert.equal(essais, 2, "une connexion partagée, rejouée une fois");
    const avis = etat.banners.filter((x) => x.title.includes("nouvelle tentative"));
    const cibles = new Set(avis.map((x) => x.id));
    assert.equal(cibles.size, 2, `les deux envois sont prévenus, vu ${cibles.size}`);
});

// 8. Un avis tardif ne rouvre pas une carte fermée.
await cas("envoi annulé : pas d'avis de reprise après coup", async () => {
    const ctx = nouvelleVie();
    await new Promise((r) => setTimeout(r, 15));
    etat.fetchImpl = async (url, init) => {
        if (!estLogin(init)) return okJson({ task_id: "t" });
        return new Promise((_, rej) => {
            const fire = () => rej(init.signal.reason);
            if (init.signal.aborted) return fire();
            init.signal.addEventListener("abort", fire);
        });
    };
    const envoi = ctx.sendUrls(["https://example.org/a.iso"], "", 7);
    await new Promise((r) => setTimeout(r, 10));
    const id = etat.banners[etat.banners.length - 1].id;
    await ctx.__onMessage({ type: "cancel", id });
    await envoi;
    const avant = etat.banners.length;

    // La connexion partagée vit sa vie : son premier essai expire après.
    await new Promise((r) => setTimeout(r, 200));
    const tardifs = etat.banners.slice(avant)
        .filter((x) => x.id === id && x.title.includes("nouvelle tentative"));
    assert.equal(tardifs.length, 0, "aucune carte rouverte après l'annulation");
});

// 9. Deux envois qui finissent ensemble ne se perdent pas.
await cas("écritures concurrentes : aucune ligne perdue", async () => {
    const ctx = nouvelleVie();
    await new Promise((r) => setTimeout(r, 15));
    // Le stockage répond lentement : la fenêtre de course est grande
    // ouverte si les écritures ne sont pas sérialisées.
    const lent = (fn) => async (...a) => {
        await new Promise((r) => setTimeout(r, 5));
        return fn(...a);
    };
    const brut = ctx.browser.storage.local;
    ctx.browser.storage.local = { get: lent(brut.get), set: lent(brut.set) };

    etat.fetchImpl = async (url, init) => {
        if (estLogin(init)) { etat.logins += 1; return okJson({ sid: "S" }); }
        return { ok: true, status: 200, json: async () => ({ success: false, error: { code: 403 } }) };
    };
    await Promise.all([
        ctx.sendUrls(["https://example.org/a.iso"], "video", 7),
        ctx.sendUrls(["https://example.org/b.iso"], "video", 8),
        ctx.sendUrls(["https://example.org/c.iso"], "video", 9),
    ]);
    assert.equal(local.pending.length, 3, `trois échecs attendus, vu ${local.pending.length}`);
    assert.equal(local.log.length, 3, `trois lignes de journal, vu ${local.log.length}`);
    const liens = new Set(local.pending.map((e) => e.url));
    assert.equal(liens.size, 3, "les trois liens sont distincts et présents");
});

// 10. Le popup ne retire plus une ligne lui-même.
await cas("retrait depuis le popup : passe par la page de fond", async () => {
    const ctx = nouvelleVie();
    await new Promise((r) => setTimeout(r, 15));
    etat.fetchImpl = async (url, init) => {
        if (estLogin(init)) { etat.logins += 1; return okJson({ sid: "S" }); }
        return { ok: true, status: 200, json: async () => ({ success: false, error: { code: 403 } }) };
    };
    await ctx.sendUrls(["https://example.org/a.iso"], "video", 7);
    assert.equal(local.pending.length, 1);

    const r = await ctx.__onMessage({ type: "forget", url: "https://example.org/a.iso", destination: "video" });
    assert.equal(r.ok, true, "la page de fond confirme le retrait");
    assert.equal(local.pending.length, 0, "la ligne est partie");

    const r2 = await ctx.__onMessage({ type: "forget", url: "https://example.org/inconnu", destination: "" });
    assert.equal(r2.ok, false, "retirer une ligne absente ne casse rien");
});

// 11. Deux 107 simultanés n'ouvrent qu'une connexion.
await cas("deux SID refusés ensemble : une seule reconnexion", async () => {
    const ctx = nouvelleVie();
    await new Promise((r) => setTimeout(r, 15));
    await ctx.sendUrls(["https://example.org/amorce.iso"], "", 7);
    assert.equal(etat.logins, 1, "la session est ouverte");

    // DSM refuse le SID en place pour les deux envois suivants.
    const perime = new Set();
    etat.fetchImpl = async (url, init) => {
        if (estLogin(init)) { etat.logins += 1; return okJson({ sid: `N${etat.logins}` }); }
        const sid = init.body.get("_sid");
        if (!perime.has(sid) && sid === "S1") {
            return { ok: true, status: 200, json: async () => ({ success: false, error: { code: 107 } }) };
        }
        return okJson({ task_id: "t" });
    };
    await Promise.all([
        ctx.sendUrls(["https://example.org/a.iso"], "", 7),
        ctx.sendUrls(["https://example.org/b.iso"], "", 8),
    ]);
    assert.equal(etat.logins, 2, `une seule reconnexion pour deux refus, vu ${etat.logins - 1}`);
});

// 12. Changer de mot de passe pendant une connexion en vol.
await cas("mot de passe changé en vol : l'ancien SID n'est pas gardé", async () => {
    const ctx = nouvelleVie();
    await new Promise((r) => setTimeout(r, 15));
    let debloque;
    const lente = new Promise((r) => { debloque = r; });
    etat.fetchImpl = async (url, init) => {
        if (estLogin(init)) { etat.logins += 1; await lente; return okJson({ sid: "ANCIEN" }); }
        return okJson({ task_id: "t" });
    };
    const envoi = ctx.sendUrls(["https://example.org/a.iso"], "", 7);
    await new Promise((r) => setTimeout(r, 10));

    // L'utilisateur change son mot de passe pendant que la connexion court.
    local.password = "nouveau";
    await ctx.__onStorage({ password: { newValue: "nouveau" } }, "local");
    debloque();
    const r = await envoi;

    assert.equal(r[0].ok, false, "l'envoi échoue plutôt que d'utiliser un SID douteux");
    assert.match(r[0].message, /réglages ont changé/i, r[0].message);
    assert.equal(session.session, undefined, "l'ancien SID n'est pas enregistré");
});

// 13. Le battement tient la page éveillée, puis la laisse dormir.
await cas("battement : pendant l'envoi seulement", async () => {
    const ctx = nouvelleVie();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(etat.battements, 0, "au repos, aucun appel pour rester éveillé");

    let debloque;
    const lente = new Promise((r) => { debloque = r; });
    etat.fetchImpl = async (url, init) => {
        if (estLogin(init)) return okJson({ sid: "S" });
        await lente;
        return okJson({ task_id: "t" });
    };
    const envoi = ctx.sendUrls(["https://example.org/a.iso"], "", 7);
    await new Promise((r) => setTimeout(r, 70));
    const pendant = etat.battements;
    assert.ok(pendant >= 3, `la page est tenue éveillée, ${pendant} appels`);

    debloque();
    await envoi;
    const fini = etat.battements;
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(etat.battements, fini, "l'envoi fini, plus aucun appel");
});

// 14. Deux envois qui se chevauchent : le battement tient jusqu'au dernier.
await cas("battement : tenu jusqu'au dernier envoi", async () => {
    const ctx = nouvelleVie();
    await new Promise((r) => setTimeout(r, 40));
    let debloqueA, debloqueB;
    const a = new Promise((r) => { debloqueA = r; });
    const b = new Promise((r) => { debloqueB = r; });
    etat.fetchImpl = async (url, init) => {
        if (estLogin(init)) return okJson({ sid: "S" });
        await (String(init.body).includes("a.iso") ? a : b);
        return okJson({ task_id: "t" });
    };
    const ea = ctx.sendUrls(["https://example.org/a.iso"], "", 7);
    const eb = ctx.sendUrls(["https://example.org/b.iso"], "", 8);
    await new Promise((r) => setTimeout(r, 50));

    debloqueA(); await ea;
    const apresPremier = etat.battements;
    await new Promise((r) => setTimeout(r, 70));
    assert.ok(etat.battements > apresPremier, "le second envoi tient encore la page");

    debloqueB(); await eb;
    const apresDernier = etat.battements;
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(etat.battements, apresDernier, "le dernier fini, le battement cesse");
});

// 15. Le 105 d'une session oubliée pendant la nuit se rattrape tout seul.
await cas("105 sur SID recyclé : reconnexion et succès", async () => {
    const ctx = nouvelleVie();
    await new Promise((r) => setTimeout(r, 15));

    // Premier envoi : connexion neuve, tout va bien. Le SID reste en cache.
    etat.fetchImpl = async (url, init) => {
        if (estLogin(init)) { etat.logins += 1; return okJson({ sid: "NUIT" }); }
        return okJson({ task_id: "t" });
    };
    await ctx.sendUrls(["https://example.org/soir.iso"], "", 7);
    assert.equal(etat.logins, 1, "une seule connexion le soir");

    // Le matin, le NAS a oublié la session et répond 105 au vieux SID.
    let mort = true;
    etat.fetchImpl = async (url, init) => {
        if (estLogin(init)) { etat.logins += 1; mort = false; return okJson({ sid: "MATIN" }); }
        if (mort) return koJson(105);
        return okJson({ task_id: "t" });
    };
    const r = await ctx.sendUrls(["https://example.org/matin.iso"], "", 7);
    assert.equal(r[0].ok, true, "l'envoi du matin aboutit");
    assert.equal(etat.logins, 2, "une reconnexion, pas plus");
    const liste = (await ctx.browser.storage.local.get({ pending: [] })).pending;
    assert.equal(liste.length, 0, "rien n'entre dans la liste des échecs");
});

// 16. Un compte vraiment sans droits n'est pas maquillé en session morte.
await cas("105 deux fois : les droits sont bien en cause", async () => {
    const ctx = nouvelleVie();
    await new Promise((r) => setTimeout(r, 15));
    etat.fetchImpl = async (url, init) => {
        if (estLogin(init)) { etat.logins += 1; return okJson({ sid: "S" }); }
        return okJson({ task_id: "t" });
    };
    await ctx.sendUrls(["https://example.org/a.iso"], "", 7);

    etat.fetchImpl = async (url, init) => {
        if (estLogin(init)) { etat.logins += 1; return okJson({ sid: "S2" }); }
        return koJson(105);
    };
    const r = await ctx.sendUrls(["https://example.org/b.iso"], "", 7);
    assert.equal(r[0].ok, false, "l'envoi échoue");
    assert.match(r[0].message, /droits/, "le message parle bien des droits");
    assert.equal(etat.logins, 2, "un seul second essai, pas une boucle");
});

// 17. Un 105 sur une connexion neuve ne provoque aucun second essai.
await cas("105 sans cache : aucune reconnexion inutile", async () => {
    const ctx = nouvelleVie();
    await new Promise((r) => setTimeout(r, 15));
    etat.fetchImpl = async (url, init) => {
        if (estLogin(init)) { etat.logins += 1; return okJson({ sid: "S" }); }
        return koJson(105);
    };
    const r = await ctx.sendUrls(["https://example.org/a.iso"], "", 7);
    assert.equal(r[0].ok, false);
    assert.equal(etat.logins, 1, "le SID était neuf : rien à rejouer");
});

// 18. Un lot entier ne rouvre pas la session à chaque lien, et écrire le
// journal entre deux liens ne l'efface pas non plus.
await cas("un lot de dix envois : une seule connexion", async () => {
    const ctx = nouvelleVie();
    await new Promise((r) => setTimeout(r, 15));
    const liens = Array.from({ length: 10 }, (_, i) => `https://example.org/${i}.iso`);
    const r = await ctx.sendUrls(liens, "video", 7);
    assert.equal(r.filter((x) => x.ok).length, 10, "les dix tâches sont créées");
    assert.equal(etat.logins, 1, `une seule connexion attendue, ${etat.logins} vue(s)`);
    assert.equal((await ctx.synoLogRead()).length, 10, "dix lignes de journal");
});

clearInterval(keepAlive);
console.log(`\n${n} cas, tous au vert`);
