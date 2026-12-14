# WooCommerce billing demo fixtures

Use WireMock to stand in for the Woo Marketplace Billing API. The Docker stack adds a small demo checkout so a browser can approve a mock purchase and send the signed event Moda expects. The contract uses the plan name and quote from Moda, so the same mappings work for each paid plan and each available top-up pack.

## What this covers

| Scenario                        | Driver                                                            | Check in Moda                                                                                                                         |
| ------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Free onboarding                 | Connect the store                                                 | Moda grants the Free plan and lifetime credits. There is no Woo provider call.                                                        |
| Free to paid                    | Choose a plan and approve the demo checkout                       | Pending purchase becomes active after the subscription activation webhook.                                                            |
| Upgrade or downgrade            | Choose another paid plan and approve                              | Updated plan appears with the same provider contract ID.                                                                              |
| Decline or abandon              | Click Decline or close the demo checkout                          | No activation or credit grant. Moda may still show the pending operation. Use a fresh test state before filming a different purchase. |
| Credit top-up                   | Select a pack and approve                                         | The corresponding purchased credits appear once in purchase history. Repeat for each pack you want to show.                           |
| Webhook replay                  | Run the operator's replay action                                  | The same signed event arrives again. Credits and allowances are not granted twice.                                                    |
| Pause or renew                  | Run pause or renew                                                | Failed payment evidence pauses the subscription. Renewal has a new completed payment and coverage window.                             |
| Cancel or return to Free        | Cancel in WordPress, deliver cancel, then term-end                | Cancellation preserves prepaid coverage. Term-end closes it.                                                                          |
| Refund                          | Prepare the mock charge refund in Moda Admin, then deliver refund | The held credits are settled after the signed refund event. The Woo Orders and vendor refund screens are outside this fixture.        |
| Provider authentication failure | Call the local provider with an incorrect mock credential         | The simulator returns Woo-shaped HTTP 401 without creating a contract.                                                                |

## Start Docker and the tunnel

From this directory:

1. Copy `.env.example` to `.env`. Supply a fresh mock API key, API secret and webhook secret. These are fixture credentials. Set `MOCK_WEBHOOK_URL` to the authorized receiver that will validate the mock signature. For standalone local checkout tests, this can be a mock receiver on a reachable test endpoint that returns HTTP 204.
2. For the deployed browser, create a [Cloudflare published application route](https://developers.cloudflare.com/tunnel/get-started/#publish-an-application) for a dedicated HTTPS hostname and point it at `http://127.0.0.1:8090`. Set `MOCK_PUBLIC_ORIGIN` to that exact HTTPS origin. Leave `MOCK_STORE_ORIGIN` set to the test storefront origin.
3. Start the services:

   ```sh
   docker compose up -d
   curl --fail http://localhost:8090/healthz
   ```

The Woo-compatible base path is `/wp-json/wccom/billing/1.0/`. The port on 8090 handles authenticated provider calls and unguessable checkout links. Port 8091 is the localhost-only operator API. WireMock's administration endpoint stays inside Compose. Tunnel only port 8090.

The checkout service keeps test contracts in memory. Keep the stack running for the whole recording. Stopping the container discards its mock state and does not remove records in Moda.

## Run the demo scenarios

After the test store is wired to the mock provider, open Billing in its WordPress admin. For the walkthrough, record Free → Starter → approve → return to WordPress, then purchase one credit pack and verify the updated balance and purchase history. For a plan change, approve the new quote in the same way.

For lifecycle events, discover fixture contract IDs on the local operator endpoint. Use your mock API key as the Basic auth username. Curl prompts you for the API secret.

```sh
curl --fail-with-body --user 'YOUR_MOCK_API_KEY' \
  http://localhost:8091/contracts

curl --fail-with-body --user 'YOUR_MOCK_API_KEY' -X POST \
  http://localhost:8091/contracts/CONTRACT_ID/replay
```

Replace `replay` with `pause`, `renew`, `cancel`, `term-end` or `refund` for the selected contract. For cancel, cancel in WordPress first and let the API command complete. For renewal or prepaid expiry, wait until the mock coverage boundary. `MOCK_TERM_SECONDS` can be set to a shorter value before creating the subscription for those tests. For a credit refund, prepare the refund against the mock purchase in Moda Admin before sending provider confirmation.

Every callback signs the exact request body with HMAC-SHA256 and includes the Woo topic and signature headers. A delivery failure leaves the same event available for a retry. A replay sends the last accepted body again. HTTP 204 indicates that the receiver took the event. Check the billing UI separately after the worker runs to confirm the expected state change.

## Configure the Moda billing endpoint

On a test deployment running the Admin and API endpoint configuration changes:

1. Set `WOO_BILLING_WIREMOCK_ORIGIN` on the API deployment to the same HTTPS origin as the fixture's `MOCK_PUBLIC_ORIGIN`.
2. Set `WOO_BILLING_WIREMOCK_API_KEY` and `WOO_BILLING_WIREMOCK_API_SECRET` on the API to match the fixture's `MOCK_API_KEY` and `MOCK_API_SECRET`.
3. In Admin's **WooCommerce billing environment** card, select **sandbox**, set **WireMock billing endpoint** to the configured origin followed by `/wp-json/wccom/billing/1.0/`, and save. This routes outbound billing commands for the test deployment. Clearing the endpoint restores the WooCommerce sandbox.

The browser approval and webhook path also requires these integration steps for `woo-test.modainteract.com`:

- The API's recurring and credit checkout validators, the WordPress PHP response validator, and the JavaScript confirmation validator require official Woo hosts. The test store needs the matching exact mock confirmation origin and path enabled through trusted configuration.
- Route signed mock callbacks through a dedicated mock receiver or equivalent explicit verification path. It must authenticate the fixture key, correlate the mock contract to the test installation's billing operation, and persist receipts for the normal worker only after that check. The UUID prefix in this fixture is a debugging marker.
- Keep a separate cleanup procedure for simulated purchases, refunds and subscription state on the test tenant. The Docker service has no production database access.

These fixtures validate Moda-side billing behaviour. Woo-hosted checkout, payment processing, real merchant refund requests and vendor approval still require Woo’s issued sandbox credentials.

## Local checks

```sh
node --test scenarios.test.mjs
node --check server.mjs
docker compose config --quiet
```
