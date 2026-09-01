import base64
import hashlib
import hmac
import json
import time

import httpx


class RemoteBilling:
    def __init__(self, api_url: str, auth_secret: str, client=None):
        self.api_url = api_url.rstrip("/")
        self.auth_secret = auth_secret
        self.client = client or httpx.Client(trust_env=False, timeout=10)

    def _headers(self, telegram_id: int) -> dict:
        payload = base64.b64encode(json.dumps({"telegram_id": telegram_id, "exp": int(time.time()) + 60}, separators=(",", ":")).encode()).decode()
        signature = base64.b64encode(hmac.new(self.auth_secret.encode(), payload.encode(), hashlib.sha256).digest()).decode()
        return {"Authorization": f"Bearer {payload}.{signature}"}

    def _request(self, user_id: int, path: str, method="GET", payload=None) -> dict:
        try:
            response = self.client.request(method, f"{self.api_url}{path}", headers=self._headers(user_id), json=payload)
            response.raise_for_status()
            return response.json()
        except (httpx.HTTPError, ValueError) as error:
            raise RuntimeError("Не удалось проверить доступ к генерациям на сайте") from error

    def available(self, user_id: int) -> bool:
        return bool(self._request(user_id, "/internal/me/generation-access").get("available"))

    def consume(self, user_id: int) -> str:
        return str(self._request(user_id, "/internal/me/generation-access", method="POST")["generationId"])

    def refund(self, user_id: int, generation_id: str) -> None:
        self._request(user_id, f"/internal/me/generation-access/{generation_id}/refund", method="POST")

    def complete(self, user_id: int, generation_id: str) -> None:
        self._request(user_id, f"/internal/me/generation-access/{generation_id}/complete", method="POST")

    def grant_manual(self, owner_id: int, user_id: int, product_id: str) -> dict:
        return self._request(owner_id, "/internal/generation-entitlement", method="POST", payload={"telegram_id": user_id, "product_id": product_id})
