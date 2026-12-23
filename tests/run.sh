#!/usr/bin/env bash
# Lance les suites Node de l'extension. Aucune n'a besoin de Firefox, d'un
# réseau ou d'un NAS : chacune charge src/syno.js et src/background.js dans
# un contexte vm et leur donne un faux `browser` et un faux `fetch`.
#
# Le banc firefox/ est à part : il demande un vrai Firefox et dure plusieurs
# minutes. Voir firefox/banc.py.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
rates=0

# Les suites ne partagent rien : elles tournent ensemble, puis on rend compte
# dans l'ordre.
sorties="$(mktemp -d)"
trap 'rm -rf "$sorties"' EXIT
for suite in "$here"/test-*.mjs; do
	nom="$(basename "$suite" .mjs)"
	(
		node "$suite" >"$sorties/$nom.txt" 2>&1
		echo "$?" >"$sorties/$nom.code"
	) &
done
wait

for suite in "$here"/test-*.mjs; do
	nom="$(basename "$suite" .mjs)"
	printf '%-18s ' "$nom"
	if [ "$(cat "$sorties/$nom.code")" = 0 ]; then
		printf 'ok\n'
	else
		printf 'ÉCHEC\n'
		sed 's/^/    /' "$sorties/$nom.txt"
		rates=$((rates + 1))
	fi
done

if [ "$rates" -eq 0 ]; then
	printf '\nToutes les suites passent.\n'
else
	printf '\n%d suite(s) en échec.\n' "$rates"
fi
exit "$rates"
