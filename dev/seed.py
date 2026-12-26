"""Invented students and a month of history, so the admin area has something to show."""

import hashlib
import random
from datetime import UTC, datetime, timedelta
from uuid import uuid4

from bson import ObjectId
from web21 import cards

# Campus -> (card code, waves).
CAMPUSES = {
    "Tashkent": ("TAS", ("24_03_TAS", "24_10_TAS", "25_03_TAS")),
    "Samarkand": ("SKD", ("24_10_SKD", "25_03_SKD")),
}
# School 21 nicknames are at most eight letters.
FIRST = ("al", "be", "da", "el", "fa", "gu", "ka", "li", "mo", "na", "ro", "sa")
SECOND = ("zim", "dor", "vek", "lan", "mir")
NAMES = ("Aziz", "Dilnoza", "Jasur", "Kamila", "Madina", "Sardor", "Timur", "Zarina")
SURNAMES = ("Demo", "Sample", "Example", "Synthetic")
AGENTS = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/140.0",
    "Mozilla/5.0 (Windows NT 10.0) Firefox/142.0",
    "Mozilla/5.0 (iPhone) Safari/604.1",
    "Mozilla/5.0 (Android 15) Chrome/140.0 Mobile",
)


def student_id(number):
    return ObjectId(f"21de{number:020d}")


def seed(db):
    if db.user.count_documents({}):
        return  # `restart` keeps what is there.
    chance = random.Random(21)
    now = datetime.now(UTC)
    nicknames = ["student", "owner", "admin"] + [a + b for b in SECOND for a in FIRST]
    waves = [(campus, wave) for campus, (_, names) in CAMPUSES.items() for wave in names]
    users = []
    for number, nickname in enumerate(nicknames, 1):
        campus, wave = waves[0] if number <= 3 else waves[number % len(waves)]
        joined = now - timedelta(days=chance.randint(1, 29), hours=chance.randint(0, 23))
        users.append(
            {
                "_id": student_id(number),
                "nickname": nickname,
                "is_verified": True,
                "verified_at": joined,
                "telegram_id": 900000000 + number,
                "campus": {"short_name": campus},
                "wave_name": wave,
                "parallel": "Core program" if number % 4 else "Survival camp",
                "language": ("en", "ru", "uz", "uz_new", "tg")[number % 5],
                **({"bot_blocked_at": joined} if number % 23 == 0 else {}),
            }
        )
    users[0]["language"] = users[1]["language"] = users[2]["language"] = "en"
    db.user.insert_many(users)
    db.web_profiles.insert_many(
        {"_id": u["_id"], "name": chance.choice(NAMES), "surname": chance.choice(SURNAMES)}
        for u in users
    )

    number = 0
    for campus, (code, names) in CAMPUSES.items():
        for wave in names:
            number += 1
            cards.configure(db, campus, code, wave, number)
    for user in users[3:28]:
        cards.issue_card(db, user)

    events, devices = [], []
    for position, user in enumerate(users):
        for _ in range(chance.randint(2, 12)):
            outcome = chance.choices(("ok", "failed", "denied"), (85, 11, 4))[0]
            events.append(
                {
                    "_id": str(uuid4()),
                    "at": max(user["verified_at"], now - timedelta(minutes=chance.randint(5, 43000))),
                    "actor_id": user["_id"] if outcome == "ok" else None,
                    "subject_id": user["_id"],
                    "action": "auth.signin",
                    "outcome": outcome,
                    "service": "web",
                    "method": chance.choice(("email", "telegram", "passkey")),
                    "ip": f"192.0.2.{chance.randint(1, 254)}",
                    "user_agent": chance.choice(AGENTS),
                    "meta": {},
                }
            )
        if position % 3 == 0:
            key = str(user["_id"])
            devices.append(
                {
                    "_id": str(uuid4()),
                    "secret": hashlib.sha256(key.encode()).hexdigest(),
                    "members": {key: "email"},
                    "main": key,
                    "last_seen": now - timedelta(hours=chance.randint(1, 200)),
                    "expires": now + timedelta(days=20),
                    "label": chance.choice(AGENTS),
                }
            )
    db.security_events.insert_many(events)
    db.web_devices.insert_many(devices)
    db.auth_attempt.insert_many(
        {
            "_id": str(uuid4()),
            "user_id": str(user["_id"]),
            "status": "expired",
            "method": "qr",
            "created_at": now - timedelta(days=age),
            "expires_at": now - timedelta(days=age),
            "context": {"device": "Chrome on macOS"},
        }
        for age, user in enumerate(users[5:11], 1)
    )
    # Two senders reported for unwanted messages.
    db.peer_reports.insert_many(
        {
            "_id": str(uuid4()),
            "sender_id": users[sender]["_id"],
            "reporter_id": users[reporter]["_id"],
            "source": "message",
            "created_at": now - timedelta(hours=reporter),
            "resolved_at": None,
        }
        for sender, reporter in ((7, 4), (7, 5), (7, 6), (12, 8))
    )
