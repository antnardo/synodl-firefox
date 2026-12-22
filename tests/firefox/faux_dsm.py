"""Faux DSM local qui tarde à répondre, pour observer la page d'événements.

Aucun identifiant réel, aucun appel au vrai NAS : le but est seulement de
tenir une requête ouverte plus longtemps que le délai de mise en veille de
Firefox, et de voir si l'extension survit.
"""
import json
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs

REGLAGES = Path(__file__).with_name("delais.json")


def delais():
    try:
        return json.loads(REGLAGES.read_text())
    except Exception:
        return {"login": 0, "create": 0}


class Poignee(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        brut = b"<!DOCTYPE html><html><head><title>banc</title></head><body></body></html>"
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(brut)))
        self.end_headers()
        self.wfile.write(brut)

    def do_POST(self):
        taille = int(self.headers.get("Content-Length") or 0)
        corps = parse_qs(self.rfile.read(taille).decode())
        api = (corps.get("api") or [""])[0]
        d = delais()

        if api == "SYNO.API.Auth":
            attente, reponse = d.get("login", 0), {"success": True, "data": {"sid": "SID-BANC"}}
        else:
            attente, reponse = d.get("create", 0), {"success": True, "data": {"task_id": "t-banc"}}

        print(f"  faux DSM : {api or 'task'} reçu, je tarde {attente} s", flush=True)
        time.sleep(attente)
        brut = json.dumps(reponse).encode()
        try:
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(brut)))
            self.end_headers()
            self.wfile.write(brut)
            print(f"  faux DSM : {api or 'task'} répondu après {attente} s", flush=True)
        except BrokenPipeError:
            print(f"  faux DSM : {api or 'task'} — personne n'écoutait plus", flush=True)


if __name__ == "__main__":
    port = int(sys.argv[1])
    print(f"faux DSM sur 127.0.0.1:{port}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", port), Poignee).serve_forever()
