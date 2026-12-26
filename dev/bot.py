"""The real broadcast worker of the bot, sending to the fake Telegram of the demo.

Run by demo.ts with the bot's own virtualenv. Two things the full bot does are
stood in for here: new web students get verified, and other bot notices are
marked sent so that broadcasts do not wait behind them.
"""

import asyncio
import os
import random
import sys
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "bot"))

from aiogram import Bot  # noqa: E402
from aiogram.client.session.aiohttp import AiohttpSession  # noqa: E402
from aiogram.client.telegram import TelegramAPIServer  # noqa: E402
from app.bot.workers import broadcasts  # noqa: E402
from app.infrastructure.mongodb.client import MongoClient  # noqa: E402
from redis.asyncio import Redis  # noqa: E402


async def stand_in(container):
    db = container.mongo.db
    while True:
        # WORKAROUND for a bot defect: broadcasts.py marks a message `sent` without
        # unsetting `sending`, so web-app's unique index refuses every later send.
        # Remove once the bot unsets it.
        await db.broadcasts.update_many(
            {"status": "sent", "sending": True}, {"$unset": {"sending": ""}}
        )
        await db.web_delivery_outbox.update_many(
            {"status": "pending"}, {"$set": {"status": "done"}}
        )
        # A nickname signed up on the portal's demo sign-in.
        async for user in db.user.find({"is_verified": True, "verified_at": None}):
            await db.user.update_one(
                {"_id": user["_id"]},
                {
                    "$set": {
                        "verified_at": datetime.now(UTC),
                        "telegram_id": random.randint(910000000, 919999999),
                        "campus": {"short_name": "Tashkent"},
                        "wave_name": "25_03_TAS",
                    }
                },
            )
            await broadcasts.enqueue_welcome(container, {"_id": user["_id"]})
        await asyncio.sleep(1)


async def main():
    mongo = MongoClient(os.environ["MONGO_URI"], os.environ["MONGO_DB"])

    async def blocked(telegram_id, value):
        await mongo.db.user.update_one(
            {"telegram_id": telegram_id},
            {"$set": {"bot_blocked_at": datetime.now(UTC) if value else None}},
        )

    container = SimpleNamespace(
        mongo=mongo,
        redis=Redis.from_url(os.environ["REDIS_URL"]),
        notification_service=SimpleNamespace(set_bot_blocked=blocked),
    )
    api = TelegramAPIServer.from_base(os.environ["TELEGRAM_API"])
    async with Bot("123456:demo", session=AiohttpSession(api=api)) as bot:
        await asyncio.gather(broadcasts.run(container, bot), stand_in(container))


asyncio.run(main())
