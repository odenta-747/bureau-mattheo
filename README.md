# Bureau de Matthéo

Dashboard de révision + replanning automatique dans Google Calendar.

- **Claude** (`/planning`) crée les séances dans Google Calendar et dans Supabase.
- **Le dashboard** (GitHub Pages) montre les graphes, la liste du jour à cocher et un Pomodoro.
- **Chaque nuit à 2h**, l'Action `Replanning de 2h` décale les séances non faites, en priorité vers les contrôles proches. Elle écrit ensuite le récap du matin avec GitHub Models. En cas d'échec, une issue est ouverte : assigne-la à Copilot.

## Secrets nécessaires (Settings → Secrets and variables → Actions)

| Secret | Contenu |
|---|---|
| `SUPABASE_SERVICE_KEY` | Clé secrète Supabase (Project Settings → API Keys → secret) |
| `GOOGLE_SA_KEY` | JSON de la clé du compte de service Google |
| `CALENDAR_ID` | Ton adresse Google Calendar |
| `EDT_ICS_URL` | URL iCal de l'emploi du temps |

Le compte de service doit avoir accès à ton agenda. Dans Google Calendar : Paramètres → ton agenda → Partager avec des personnes, ajoute l'adresse `client_email` du JSON avec le droit « Apporter des modifications aux événements ».

## Tests

```bash
TZ=Europe/Paris node --test "scripts/*.test.mjs"
```

## Lancer le replanning à la main

```bash
gh workflow run replan.yml -f force=true
```
