import asyncio
import unittest
from unittest.mock import AsyncMock

from telegram import InlineKeyboardMarkup

from app.bot import _replace_with_text


class TextReplacementTests(unittest.TestCase):
    def test_replacing_photo_card_with_text_deletes_photo_and_sends_message(self):
        chat = type("Chat", (), {"send_message": AsyncMock(return_value="new-message")})()
        message = type("Message", (), {"photo": [object()], "delete": AsyncMock(), "chat": chat})()
        query = type("Query", (), {"message": message, "edit_message_text": AsyncMock()})()

        result = asyncio.run(_replace_with_text(query, "Меню", InlineKeyboardMarkup([])))

        message.delete.assert_awaited_once()
        query.edit_message_text.assert_not_awaited()
        chat.send_message.assert_awaited_once()
        self.assertEqual(result, "new-message")


if __name__ == "__main__":
    unittest.main()
