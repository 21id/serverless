"""The real web21 server in synthetic demo mode, with the built portal. Local demo only.

Run by demo.ts with web-app's own virtualenv; all settings come from the environment.
"""

import os
import sys
from dataclasses import asdict
from pathlib import Path

UPGRADE = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(Path(__file__).parent), str(UPGRADE / "web-app"), str(UPGRADE / "auth-api")]

import uvicorn  # noqa: E402
from app.application.claims import DEFAULT_CATALOG  # noqa: E402  auth-api's scope list
from fastapi import HTTPException  # noqa: E402
from fastapi.responses import FileResponse  # noqa: E402
from pymongo import MongoClient  # noqa: E402
from seed import seed  # noqa: E402
from web21 import developers, mini_apps, school  # noqa: E402
from web21.main import app  # noqa: E402

APPS_PORT = os.environ["DEMO_APPS_PORT"]
DIST = UPGRADE / "web-app" / "frontend" / "dist"

SCOPES = [
    {
        "id": spec.name,
        "titles": dict(spec.titles),
        "descriptions": dict(spec.descriptions),
        "sensitive": spec.sensitive,
        "locked": spec.locked,
        "provider": asdict(spec.provider) if spec.provider else None,
    }
    for spec in DEFAULT_CATALOG.values()
]


def fake_school(state, path, params=None, *, throttle=None):
    """Invented School 21 answers; nothing leaves this machine."""
    parts = path.strip("/").split("/")
    login = parts[2] if len(parts) > 2 and parts[1] == "participants" else "student"
    if parts[1:2] == ["campuses"] and len(parts) == 2:
        return {"campuses": [{"id": "00000000-0000-4000-8000-000000000001", "shortName": "Demo"}]}
    if parts[-1] == "participants":
        return {"participants": ["student", "owner"]}
    if parts[1] == "participants" and len(parts) == 3:
        return {
            "login": login,
            "className": "DEMO_01",
            "level": 7,
            "expValue": 640,
            "expToNextLevel": 360,
            "status": "ACTIVE",
        }
    return {}


school.fetch = fake_school
developers.catalog = lambda state, lang="en": {row["id"]: row for row in SCOPES}
# Production apps live on https://<slug>.21app.uz; here the demo host answers instead.
mini_apps.app_url = lambda settings, mini: (
    mini["url"] if mini["source"] == "external" else f"http://{mini['slug']}.localhost:{APPS_PORT}/"
)
app.state.synthetic_demo = True


@app.get("/auth/scopes")
def scopes():
    return SCOPES


@app.get("/{path:path}")
def portal(path: str):
    if path.startswith(("api/", "auth/")):
        raise HTTPException(404, "Not part of the local demo")
    file = (DIST / path).resolve()
    if not (file.is_relative_to(DIST) and file.is_file()):
        file = DIST / "index.html"
    return FileResponse(file)


if __name__ == "__main__":
    with MongoClient(os.environ["MONGO_URI"], tz_aware=True) as client:
        seed(client[os.environ["MONGO_DB"]])
    uvicorn.run(app, host="127.0.0.1", port=int(os.environ["DEMO_PORTAL_PORT"]))
