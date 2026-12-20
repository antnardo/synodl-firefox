"use strict";

/**
 * popup.js — Envoi manuel d'un ou plusieurs liens.
 *
 * L'envoi passe par le script d'arrière-plan (message `send`) pour que la
 * session DSM reste partagée avec le menu contextuel.
 */

const pendingBox = document.getElementById("pending");
const pendingList = document.getElementById("pending-list");
const urlsField = document.getElementById("urls");
const destinationField = document.getElementById("destination");
const statusBox = document.getElementById("status");
const sendButton = document.getElementById("send");

function setStatus(message, kind = "") {
    statusBox.textContent = message;
    statusBox.className = `status ${kind}`;
}

function readUrls() {
    return urlsField.value
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
}

async function restore() {
    const settings = await synoLoadSettings();
    for (const destination of settings.destinations) {
        destinationField.add(new Option(destination, destination));
    }
    destinationField.add(new Option("Dossier par défaut du NAS", ""));

    if (!settings.host || !settings.username) {
        setStatus("SynoDL n'est pas encore configuré.", "ko");
        sendButton.disabled = true;
        return;
    }

    // Les échecs en attente se listent plus bas, avec leur heure et de quoi
    // les retenter : rien dans la zone de statut, qui ne dit que le sort de
    // l'envoi en cours.
    await renderPending();
}

async function onSend() {
    const urls = readUrls();
    if (urls.length === 0) {
        setStatus("Saisissez au moins un lien.", "ko");
        return;
    }

    sendButton.disabled = true;
    setStatus("Envoi…");
    const results = await browser.runtime.sendMessage({
        type: "send",
        urls,
        destination: destinationField.value,
    });
    sendButton.disabled = false;

    const failures = results.filter((result) => !result.ok);
    if (failures.length === 0) {
        setStatus(`${results.length} lien(s) ajouté(s).`, "ok");
        urlsField.value = "";
        return;
    }
    setStatus(
        failures.map((result) => `${result.url}\n${result.message}`).join("\n\n"),
        "ko"
    );
}

async function onFromTab() {
    const [tab] = await browser.tabs.query({
        active: true,
        currentWindow: true,
    });
    if (!tab || !tab.url) {
        setStatus("URL de l'onglet indisponible.", "ko");
        return;
    }
    const lines = readUrls();
    if (!lines.includes(tab.url)) {
        lines.push(tab.url);
    }
    urlsField.value = lines.join("\n");
}

/** Heure seule : la liste ne garde que des échecs récents. */
function heureEchec(t) {
    return new Date(t).toLocaleTimeString("fr-FR", {
        hour: "2-digit",
        minute: "2-digit",
    });
}

/**
 * Dessine la liste des échecs en attente, chacun avec de quoi le retenter
 * ou le retirer. Construite par le DOM et non par du HTML : un nom de
 * fichier venu d'un lien ne doit jamais devenir du balisage.
 */
async function renderPending() {
    const pending = await synoPendingRead();
    pendingList.textContent = "";
    pendingBox.hidden = pending.length === 0;

    for (const echec of pending.slice().reverse()) {
        const ligne = document.createElement("div");
        ligne.className = "pending-row";

        const texte = document.createElement("div");
        texte.className = "pending-text";

        const titre = document.createElement("div");
        titre.className = "pending-link";
        titre.textContent = `${heureEchec(echec.t)}  ${synoShortLabel(
            echec.url
        )}`;
        titre.title = echec.url;
        texte.append(titre);

        const raison = document.createElement("div");
        raison.className = "pending-why";
        raison.textContent = echec.code
            ? `${echec.message} (code ${echec.code})`
            : echec.message;
        raison.title = echec.message;
        texte.append(raison);

        if (echec.maybeCreated) {
            const garde = document.createElement("div");
            garde.className = "pending-warn";
            garde.textContent =
                "La tâche a peut-être été créée : vérifiez avant de retenter.";
            texte.append(garde);
        }
        ligne.append(texte);

        const boutons = document.createElement("div");
        boutons.className = "pending-actions";

        const retenter = document.createElement("button");
        retenter.type = "button";
        retenter.className = "primary";
        retenter.textContent = "Retenter";
        retenter.addEventListener("click", async () => {
            // Désarmer tout de suite : le second clic d'un double clic ne
            // doit pas partir, et le fond refuse déjà les doublons.
            retenter.disabled = true;
            retirer.disabled = true;
            raison.textContent = "Envoi en cours…";
            const reponse = await browser.runtime.sendMessage({
                type: "retry",
                url: echec.url,
                destination: echec.destination,
            });
            // La liste se redessine seule par storage.onChanged ; il ne
            // reste à traiter que le refus pour cause d'envoi déjà en vol.
            if (reponse && reponse.busy) {
                retenter.disabled = false;
                retirer.disabled = false;
                raison.textContent = "Envoi déjà en cours.";
            }
        });
        boutons.append(retenter);

        const retirer = document.createElement("button");
        retirer.type = "button";
        retirer.className = "ghost";
        retirer.textContent = "Retirer";
        retirer.title = "Oublier cet échec sans le retenter";
        retirer.addEventListener("click", async () => {
            retenter.disabled = true;
            retirer.disabled = true;
            // Écrire depuis le popup courrait avec la page de fond, qui
            // a sa propre file : on lui laisse toutes les écritures.
            await browser.runtime.sendMessage({
                type: "forget",
                url: echec.url,
                destination: echec.destination,
            });
            await renderPending();
        });
        boutons.append(retirer);

        ligne.append(boutons);
        pendingList.append(ligne);
    }
}

// La liste vit dans le stockage : la suivre tient le popup à jour pendant
// qu'un envoi se joue dans le script de fond, popup ouvert ou non.
browser.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.pending) {
        renderPending();
    }
});

document.getElementById("send").addEventListener("click", onSend);
document.getElementById("from-tab").addEventListener("click", onFromTab);
document.getElementById("open-options").addEventListener("click", () => {
    browser.runtime.openOptionsPage();
    window.close();
});
restore();
