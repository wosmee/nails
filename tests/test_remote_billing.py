import base64
import hashlib
import hmac
import json
import time
import unittest

import httpx

from app.remote_billing import RemoteBilling


class Response:
    def __init__(self, data, error=None):
        self.data = data
        self.error = error

    def json(self):
        if isinstance(self.data, Exception):
            raise self.data
        return self.data

    def raise_for_status(self):
        if self.error is not None:
            raise self.error


class Client:
    """Фейковый httpx-клиент: записывает запросы и отдаёт заданные ответы."""

    def __init__(self, responses):
        self.requests = []
        self.responses = list(responses)

    def request(self, method, url, headers, json=None):
        self.requests.append((method, url, headers, json))
        return self.responses.pop(0)


def decode_token(headers):
    authorization = headers["Authorization"]
    assert authorization.startswith("Bearer ")
    token = authorization[len("Bearer "):]
    payload_part, _, signature_part = token.partition(".")
    return payload_part, signature_part


class RemoteBillingTokenTests(unittest.TestCase):
    def test_token_is_a_signed_payload_with_telegram_id_and_sixty_second_expiry(self):
        client = Client([Response({"available": True})])
        billing = RemoteBilling("https://api.example", "secret", client=client)
        before = int(time.time())

        billing.available(42)

        after = int(time.time())
        _method, _url, headers, _payload = client.requests[0]
        payload_part, signature_part = decode_token(headers)
        payload = json.loads(base64.b64decode(payload_part))
        self.assertEqual(payload["telegram_id"], 42)
        self.assertGreaterEqual(payload["exp"], before + 60)
        self.assertLessEqual(payload["exp"], after + 60)
        expected_signature = base64.b64encode(
            hmac.new(b"secret", payload_part.encode(), hashlib.sha256).digest()
        ).decode()
        self.assertEqual(signature_part, expected_signature)


class RemoteBillingRequestTests(unittest.TestCase):
    def test_consume_posts_to_the_generation_access_endpoint(self):
        client = Client([Response({"generationId": "gen-1"})])
        billing = RemoteBilling("https://api.example/", "secret", client=client)

        self.assertEqual(billing.consume(42), "gen-1")

        method, url, _headers, payload = client.requests[0]
        self.assertEqual((method, url, payload), ("POST", "https://api.example/internal/me/generation-access", None))

    def test_refund_posts_to_the_generation_refund_endpoint(self):
        client = Client([Response({})])
        billing = RemoteBilling("https://api.example", "secret", client=client)

        self.assertIsNone(billing.refund(42, "gen-1"))

        method, url, _headers, payload = client.requests[0]
        self.assertEqual((method, url, payload), ("POST", "https://api.example/internal/me/generation-access/gen-1/refund", None))

    def test_complete_posts_to_the_generation_complete_endpoint(self):
        client = Client([Response({})])
        billing = RemoteBilling("https://api.example", "secret", client=client)

        self.assertIsNone(billing.complete(42, "gen-1"))

        method, url, _headers, payload = client.requests[0]
        self.assertEqual((method, url, payload), ("POST", "https://api.example/internal/me/generation-access/gen-1/complete", None))

    def test_grant_manual_signs_as_the_owner_and_sends_the_target_user(self):
        client = Client([Response({"ok": True})])
        billing = RemoteBilling("https://api.example", "secret", client=client)

        self.assertEqual(billing.grant_manual(101, 42, "package-starter"), {"ok": True})

        method, url, headers, payload = client.requests[0]
        self.assertEqual((method, url), ("POST", "https://api.example/internal/generation-entitlement"))
        self.assertEqual(payload, {"telegram_id": 42, "product_id": "package-starter"})
        owner_payload = json.loads(base64.b64decode(decode_token(headers)[0]))
        self.assertEqual(owner_payload["telegram_id"], 101)


class RemoteBillingFailureTests(unittest.TestCase):
    def test_http_error_becomes_a_neutral_runtime_error_without_details(self):
        client = Client([Response(None, error=httpx.HTTPStatusError("500 internal secret-detail", request=None, response=None))])
        billing = RemoteBilling("https://api.example", "secret", client=client)

        with self.assertRaises(RuntimeError) as caught:
            billing.consume(42)
        self.assertEqual(str(caught.exception), "Не удалось проверить доступ к генерациям на сайте")
        self.assertNotIn("secret-detail", str(caught.exception))

    def test_broken_json_becomes_the_same_neutral_runtime_error(self):
        client = Client([Response(ValueError("no json here"))])
        billing = RemoteBilling("https://api.example", "secret", client=client)

        with self.assertRaises(RuntimeError) as caught:
            billing.available(42)
        self.assertEqual(str(caught.exception), "Не удалось проверить доступ к генерациям на сайте")


class RemoteBillingClientDefaultsTests(unittest.TestCase):
    def test_default_client_ignores_proxy_environment_variables(self):
        billing = RemoteBilling("https://api.example", "secret")

        self.assertFalse(billing.client.trust_env)


if __name__ == "__main__":
    unittest.main()
