# Bureau de Matthéo — consignes pour Copilot

Tu maintiens cette app de révision. Claude crée les séances ; toi, tu gardes le replanning de 2h en état de marche.

## Architecture
- `index.html`, `style.css`, `app.js` : dashboard statique servi par GitHub Pages. Pas de build, pas de framework. Chart.js via CDN.
- Données : Supabase, schéma `bureau` (non exposé). Accès uniquement par RPC :
  - publiques, protégées par code : `bureau_has_pin`, `bureau_set_pin`, `bureau_dashboard(p_pin)`, `bureau_mark(p_pin, p_id, p_done, p_minutes)` ;
  - réservées à la clé secrète : `bureau_admin_state(p_day)`, `bureau_admin_apply(p_moves, p_day, p_recap)`.
- `scripts/plan.mjs` : logique pure (iCal, créneaux libres, priorité aux contrôles, placement). Testée par `scripts/plan.test.mjs`.
- `scripts/replan.mjs` : job de 2h. Lit l'emploi du temps (iCal) et Google Calendar, décale les séances non faites, écrit le récap.
- `config.json` : fenêtres de travail par jour (0 = dimanche), marges, limite quotidienne.
- `.github/workflows/replan.yml` : cron + issue automatique en cas d'échec.

## Règles
- Interface et messages en français.
- Aucune donnée personnelle dans le dépôt (il est public) : e-mail, URL d'emploi du temps et clés restent dans les secrets.
- Zéro dépendance npm : Node 22 natif (`fetch`, `node:test`, `node:crypto`).
- Pas de mutation : créer de nouveaux objets.
- Avant toute PR : `TZ=Europe/Paris node --test "scripts/*.test.mjs"` doit passer. Ajoute un test pour chaque bug corrigé.
- Ne modifie pas le schéma Supabase depuis ce dépôt : décris le changement dans la PR.
