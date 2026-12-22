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

for suite in "$here"/test-*.mjs; do
	nom="$(basename "$suite" .mjs)"
	printf '%-18s ' "$nom"
	if sortie="$(node "$suite" 2>&1)"; then
		printf 'ok\n'
	else
		printf 'ÉCHEC\n'
		printf '%s\n' "$sortie" | sed 's/^/    /'
		rates=$((rates + 1))
	fi
done

if [ "$rates" -eq 0 ]; then
	printf '\nToutes les suites passent.\n'
else
	printf '\n%d suite(s) en échec.\n' "$rates"
fi
exit "$rates"
