import base64
import hashlib
import hmac
import json
import time
import httpx


class RemoteFavorites:
    def __init__(self, api_url: str, auth_secret: str, client=None):
        self.api_url = api_url.rstrip("/")
        self.auth_secret = auth_secret
        self.client = client or httpx.Client(trust_env=False, timeout=10)

    def _token(self, telegram_id: int) -> str:
        payload = base64.b64encode(json.dumps({"telegram_id": telegram_id, "exp": int(time.time()) + 60}, separators=(",", ":")).encode()).decode()
        signature = base64.b64encode(hmac.new(self.auth_secret.encode(), payload.encode(), hashlib.sha256).digest()).decode()
        return f"{payload}.{signature}"

    def _request(self, user_id: int, path: str, method="GET", payload=None) -> dict:
        try:
            response = self.client.request(
                method,
                f"{self.api_url}{path}",
                headers={"Authorization": f"Bearer {self._token(user_id)}"},
                json=payload,
            )
            response.raise_for_status()
            return response.json()
        except (httpx.HTTPError, ValueError) as error:
            raise RuntimeError("Не удалось синхронизировать избранное") from error

    def list_ids(self, user_id: int) -> list[int]:
        return [int(design_id) for design_id in self._request(user_id, "/me/favorites").get("designIds", [])]

    def toggle(self, user_id: int, design_id: int) -> bool:
        return bool(self._request(user_id, f"/me/favorites/{design_id}", method="POST").get("favorite"))

    def merge_local(self, user_id: int, local_ids: list[int]) -> list[int]:
        remote_ids = self.list_ids(user_id)
        remote_set = set(remote_ids)
        for design_id in local_ids:
            if design_id not in remote_set:
                self.toggle(user_id, design_id)
                remote_ids.insert(0, design_id)
                remote_set.add(design_id)
        return remote_ids

    def set_favorite(self, user_id: int, design_id: int, favorite: bool) -> bool:
        """Make the server match the requested state despite its toggle-only API."""
        current_ids = set(self.list_ids(user_id))
        if (design_id in current_ids) != favorite:
            return self.toggle(user_id, design_id)
        return favorite

    def set_role(self, user_id: int, role: str, actor_id: int | None = None):
        if role not in {"master", "user"}:
            raise ValueError("Неизвестная серверная роль")
        return self._request(actor_id if actor_id is not None else user_id, "/internal/user-role", method="POST", payload={"telegram_id": user_id, "role": role})

    def sync_public_catalog(self, owner_id: int, cards: list[dict]) -> dict:
        return self._request(owner_id, "/internal/public-catalog/sync", method="POST", payload={"cards": cards})

    def sync_admin_card(self, owner_id: int, card: dict) -> dict:
        return self._request(owner_id, "/internal/admin-catalog/sync", method="POST", payload=card)

    def sync_admin_cards(self, owner_id: int, cards: list[dict]) -> dict:
        return self._request(owner_id, "/internal/admin-catalog/sync", method="POST", payload={"cards": cards})

    def remove_admin_card(self, owner_id: int, design_id: int) -> dict:
        return self._request(owner_id, f"/internal/admin-catalog/{design_id}", method="DELETE")

    def pending_admin_operations(self, owner_id: int) -> list[dict]:
        return self._request(owner_id, "/internal/admin-catalog/operations").get("operations", [])

    def sync_admin_users(self, owner_id: int, users: list[dict]) -> dict:
        return self._request(owner_id, "/internal/admin-users/sync", method="POST", payload={"users": users})

    def pending_admin_user_operations(self, owner_id: int) -> list[dict]:
        return self._request(owner_id, "/internal/admin-users/operations").get("operations", [])

    def pending_website_support_requests(self, owner_id: int) -> list[dict]:
        return self._request(owner_id, "/internal/support-requests").get("requests", [])

    def complete_website_support_request(self, owner_id: int, request_id: str, status: str, error: str = "") -> dict:
        return self._request(owner_id, f"/internal/support-requests/{request_id}/complete", method="POST", payload={"status": status, "error": error})

    def complete_admin_user_operation(self, owner_id: int, operation_id: str, status: str, error: str = "") -> dict:
        return self._request(owner_id, f"/internal/admin-users/operations/{operation_id}/complete", method="POST", payload={"status": status, "error": error})

    def complete_admin_operation(self, owner_id: int, operation_id: str, status: str, error: str = "") -> dict:
        return self._request(owner_id, f"/internal/admin-catalog/operations/{operation_id}/complete", method="POST", payload={"status": status, "error": error})
