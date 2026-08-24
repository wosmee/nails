import asyncio
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock

from telegram import InlineKeyboardMarkup

from app.bot import _replace_card_message


class CardReplacementTests(unittest.TestCase):
    def test_card_replacement_sends_the_requested_new_photo(self):
        with tempfile.TemporaryDirectory() as directory:
            image = Path(directory) / "next-card.jpg"
            image.write_bytes(b"photo")
            chat = type("Chat", (), {"send_photo": AsyncMock()})()
            message = type("Message", (), {"delete": AsyncMock(), "chat": chat})()
            query = type("Query", (), {"message": message})()

            asyncio.run(_replace_card_message(query, image, "Следующая карточка", InlineKeyboardMarkup([])))

            message.delete.assert_awaited_once()
            chat.send_photo.assert_awaited_once()
            kwargs = chat.send_photo.await_args.kwargs
            self.assertEqual(kwargs["caption"], "Следующая карточка")
            photo_argument = chat.send_photo.await_args.args[0]
            self.assertEqual(photo_argument.filename, "next-card.jpg")


if __name__ == "__main__":
    unittest.main()
