import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from app.main import (
    HouseLookupError,
    InvokeRequest,
    app,
    find_house_by_code_for_owner,
    invoke_agent,
)
from app.nest_client import _build_booking_dto_payload


class InvokeAgentTests(unittest.IsolatedAsyncioTestCase):
    def test_agent_routes_include_api_prefixed_gateway_paths(self) -> None:
        route_paths = {route.path for route in app.routes}

        self.assertIn("/api/agent/invoke", route_paths)
        self.assertIn("/api/agent/resume", route_paths)

    @patch("app.main.find_available_house_by_code", new_callable=AsyncMock)
    async def test_proposes_booking_for_house_returned_by_nest(
        self, lookup_house: AsyncMock
    ) -> None:
        lookup_house.return_value = {
            "_id": "house-123",
            "ownerId": "owner-456",
            "ownerfullname": "House Owner",
            "houseCode": "CODE-123",
            "city": "Valencia",
            "state": "Carabobo",
            "RentPrice": 500,
        }
        request = InvokeRequest(
            runId="run-1",
            threadId="thread-1",
            userId="tenant-789",
            prompt="Book CODE-123",
            context={"houseCode": "CODE-123"},
        )

        result = await invoke_agent(request)

        lookup_house.assert_awaited_once_with("CODE-123")
        self.assertEqual(result.status, "awaiting_approval")
        self.assertIsNotNone(result.proposedAction)
        self.assertEqual(result.proposedAction.payload["houseId"], "house-123")
        self.assertEqual(result.proposedAction.payload["ownerId"], "owner-456")
        self.assertEqual(result.proposedAction.payload["tenantId"], "tenant-789")

    def test_booking_payload_matches_nest_booking_fields(self) -> None:
        payload = _build_booking_dto_payload(
            user_id="tenant-789",
            payload={
                "ownerId": "owner-456",
                "houseId": "house-123",
                "houseCode": "CODE-123",
                "RentPrice": 500,
            },
        )

        self.assertEqual(payload["tenantId"], "tenant-789")
        self.assertEqual(payload["houseId"], "house-123")
        self.assertEqual(payload["ownerId"], "owner-456")
        self.assertEqual(payload["houseCode"], "CODE-123")

    @patch("app.main.get_expected_internal_key", return_value="internal-key")
    @patch("app.main.get_backend_base_url", return_value="http://backend.test")
    @patch("app.main.httpx.AsyncClient")
    async def test_owner_house_lookup_uses_house_route_and_filters_by_code(
        self,
        async_client: AsyncMock,
        get_backend_base_url: AsyncMock,
        get_expected_internal_key: AsyncMock,
    ) -> None:
        response = MagicMock()
        response.status_code = 200
        response.is_error = False
        response.json.return_value = {
            "houses": [
                {"_id": "house-1", "ownerId": "owner-456", "houseCode": "OTHER"},
                {"_id": "house-2", "ownerId": "owner-456", "houseCode": "CODE-123"},
            ]
        }
        client = AsyncMock()
        async_client.return_value.__aenter__.return_value = client
        client.get.return_value = response

        house = await find_house_by_code_for_owner("CODE-123", "owner-456")

        client.get.assert_awaited_once_with(
            "http://backend.test/api/house/GetListAllHousesByOwnerId/owner-456",
            headers={"X-Agent-Internal-Key": "internal-key"},
        )
        self.assertEqual(house["_id"], "house-2")

    @patch("app.main.find_available_house_by_code", new_callable=AsyncMock)
    async def test_returns_failed_result_when_house_is_unavailable(
        self, lookup_house: AsyncMock
    ) -> None:
        lookup_house.side_effect = HouseLookupError(
            "No available house was found with house code 'MISSING'."
        )
        request = InvokeRequest(
            runId="run-2",
            threadId="thread-2",
            userId="tenant-789",
            prompt="Book MISSING",
            context={"houseCode": "MISSING"},
        )

        result = await invoke_agent(request)

        self.assertEqual(result.status, "failed")
        self.assertIn("MISSING", result.error or "")
        self.assertIsNone(result.proposedAction)


if __name__ == "__main__":
    unittest.main()
