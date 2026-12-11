#!/usr/bin/env bash
# Non-régression du module d'analyse : rejoue tous les jeux mesurés contre leur cache Claude
# (aucun nouvel appel), écrit un CSV par jeu dans le dossier de thèse et un résumé.
# Usage : bash scripts/non-regression.sh [étiquette]   (étiquette = suffixe des CSV, défaut : date du jour)
U="${USERPROFILE//\\//}"
S="${PRISM_CACHE_CLAUDE:?définir PRISM_CACHE_CLAUDE (dossier des caches Claude)}"
T="$U/OneDrive - UNICANCER/Bureau/2 - Thèse & École/Thèse MAI/data/evaluation_prism/non_regression"
B="$U/OneDrive - UNICANCER/Bureau/1 - SaaS & Qualité"
D="$U/.dev/PRISM-donnees-test"
ETQ="${1:-$(date +%F_%H%M)}"
mkdir -p "$T"
declare -A JEUX=(
  [cyber]="$B/CQ Saas CyberSécu/5. Offres"
  [acc]="$B/CQ Saas Acc/10-Offres"
  [rd]="$U/OneDrive - UNICANCER/transport/Reponses AO"
  [al083]="$U/Downloads/AO_AL083_demo"
  [test]="$D/Fictif_PPE099_Echographes"
  [acp]="$D/ACP_PPE047_Offres"
  [mn]="$D/MN_PPE045_Offres"
  [rp]="$D/RP_PPE042_Offres"
  [bm]="$D/BM_2022_Offres"
)
for k in cyber acc rd al083 test acp mn rp bm; do
  [ -f "$S/v2_claude_$k.json" ] && [ -d "${JEUX[$k]}" ] || continue
  r=$(node --no-warnings scripts/eval-claude-vs-module.mjs "${JEUX[$k]}" --cache "$S/v2_claude_$k.json" --sans-verification --csv "$T/${k}_$ETQ.csv" 2>&1 | grep -E "^Accord|^CSV")
  echo "$k | $(echo "$r" | tr '\n' ' ')"
done | tee "$T/resume_$ETQ.txt"
