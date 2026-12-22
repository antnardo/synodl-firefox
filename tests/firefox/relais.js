// Script de contenu propre au banc : la page ne peut pas parler à
// l'extension, lui si. Les échanges passent par des attributs du document,
// que BiDi sait lire et écrire dans le monde de la page.
(function () {
    const racine = document.documentElement;
    const repond = (valeur) => {
        racine.setAttribute("data-banc-reponse", JSON.stringify(valeur));
    };
    const traite = async (brut) => {
        let d;
        try {
            d = JSON.parse(brut);
        } catch (e) {
            return;
        }
        if (d.action === "reglages") {
            await browser.storage.local.set(d.valeurs);
            repond({ ok: true });
        } else if (d.action === "envoi") {
            // Sans await : on veut justement partir sans attendre, comme
            // un popup que l'on referme aussitôt.
            browser.runtime.sendMessage({
                type: "send",
                urls: d.urls,
                destination: "",
            });
            repond({ ok: true });
        } else if (d.action === "etat") {
            const s = await browser.storage.local.get({
                log: [],
                pending: [],
                boots: 0,
            });
            repond({
                log: s.log.length,
                pending: s.pending.length,
                boots: s.boots,
                dernier: s.log[s.log.length - 1] || null,
            });
        }
    };
    new MutationObserver(() => {
        const d = racine.getAttribute("data-banc-demande");
        if (d) {
            racine.removeAttribute("data-banc-demande");
            traite(d);
        }
    }).observe(racine, { attributes: true, attributeFilter: ["data-banc-demande"] });
    racine.setAttribute("data-banc-pret", "1");
})();
