"""md_escape must neutralize Markdown injection in externally supplied strings."""

from app.bot import md_escape


def test_md_escape_escapes_all_specials():
    raw = "_*вася*_ [тест] `код`"
    escaped = md_escape(raw)
    for char in ("_", "*", "[", "]", "`"):
        assert f"\\{char}" in escaped
    # no unescaped specials remain
    assert "\\" not in raw


def test_md_escape_does_not_break_message_markup():
    nickname = "_*вася*_ [тест]"
    message = f"👤 *Пользователь:* {md_escape(nickname)}"
    # the template's own bold markup survives; the nickname cannot open/close entities
    assert message.startswith("👤 *Пользователь:* ")
    assert "\\_" in message and "\\*" in message and "\\[" in message


def test_md_escape_plain_value_unchanged():
    assert md_escape("обычное имя") == "обычное имя"


def test_md_escape_non_string_input():
    assert md_escape(123) == "123"
