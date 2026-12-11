# Copilot Studio agent

How to set up the Copilot Studio agent that lets the Internal Support Team query the marketplaces through this MCP
server. Connecting the server as a tool is covered in [deploy-azure.md](deploy-azure.md#copilot-studio); this page covers
the agent itself: name, description, instructions, conversation starters and settings.

Copy each block into the matching field in Copilot Studio. When tools or countries change, update this page first and
paste again, so the repo stays the source of truth.

## If the MCP wizard opens a Learn page

In some environments the **Model Context Protocol** tile under **Tools → Add a tool → New tool** opens documentation
instead of the setup wizard: the wizard isn't enabled there. Connect the server through a custom connector instead;
Copilot Studio treats it the same way.

Create the connector **inside a solution**. A connector created outside one (Power Apps → Custom connectors) is
converted when it's added to the agent, and the conversion leaves it unreadable: every call, even the owner's, then
fails with "does not have permission to custom connector", and it can't be edited or deleted. Existing connections keep
working for a while, so it looks like it broke later.

1. Copy [copilot-studio-connector.yaml](copilot-studio-connector.yaml) outside the repo, replacing `HOST` (the endpoint
   `scripts/deploy-azure.sh status` reports, without `https://`) and `API_APP_ID` (the "LCMP MCP API" app's
   application ID). The pre-commit hook rejects the filled copy if it lands in the repo. Keep its `securityDefinitions`
   as they are: that is the form Power Apps saves for Azure Active Directory, and a tenant v2.0 URL there imports as
   the Authorization URL, which the editor then can't reliably change.
2. In [Power Apps](https://make.powerapps.com), switch to the **same environment as the agent**, then **Solutions →**
   the agent's solution (for an agent in the default environment, **Common Data Services Default Solution**) **→ New →
   Automation → Custom connector → Import an OpenAPI file**, and pick the file.
3. On **Security**, choose **OAuth 2.0** and identity provider **Azure Active Directory** (the import defaults to Generic
   OAuth 2, which asks for a refresh URL). Values, from stage 11 of the deploy script:
   - Client ID and secret: the "LCMP MCP - Copilot Studio" app registration and its secret.
   - Authorization URL `https://login.microsoftonline.com`, tenant ID `common`, on-behalf-of login off.
   - Resource URL: the API app's ID URI, `api://<API app ID>`.
   - Scope: `api://<API app ID>/access_as_user offline_access`.
4. **Create connector**, then read the **Redirect URL** on the Security tab. It is derived from the connector's name and
   solution prefix (e.g. `…/redirect/<prefix>-5f<name>-<suffix>`), so it changes every time the connector is recreated
   or renamed. Add it to the "LCMP MCP - Copilot Studio" app registration (Entra admin centre → App registrations →
   Authentication → Web redirect URIs) **before** creating a connection, or sign-in fails with AADSTS50011. Editing
   the app needs its owner or the Cloud Application Administrator role; keep the maintainer listed as owner of both app
   registrations so this doesn't need an admin ticket.
5. On **Test**, create a connection and sign in, to check that the sign-in works.
6. In Copilot Studio: **Tools → Add a tool**, filter on **Model Context Protocol**, pick the connector, create
   the connection and **Add to agent**. Then set End user credentials as below.

### Diagnose the connector

The connector has two records: one in the connector service and one in Dataverse. A healthy solution connector's
connector-service record names its Dataverse record in `xrmConnectorId`; an empty value on a connector that has a
Dataverse record is the broken conversion above. These read-only queries use the maintainer's `az` sign-in; run them in
PowerShell (from the Bash sandbox, Dataverse calls get no connection). `$E` is the environment name (`Default-<tenant
ID>` for the default environment).

```powershell
$T = az account get-access-token --resource https://service.powerapps.com/ --query accessToken -o tsv
$api = 'https://api.powerapps.com/providers/Microsoft.PowerApps'
# Connector-service records: name, display name, Dataverse link, redirect URL
(Invoke-RestMethod -Headers @{Authorization="Bearer $T"} -Uri "$api/apis?api-version=2016-11-01&`$filter=environment eq '$E' and IsCustomApi eq 'True'").value |
  ForEach-Object { "$($_.name) | $($_.properties.displayName) | xrm=$($_.properties.xrmConnectorId) | $($_.properties.connectionParameters.token.oAuthSettings.redirectUrl)" }
# Connections and their status
(Invoke-RestMethod -Headers @{Authorization="Bearer $T"} -Uri "$api/connections?api-version=2016-11-01&`$filter=environment eq '$E'").value |
  ForEach-Object { "$($_.name) | $($_.properties.apiId -replace '.*/','') | $($_.properties.statuses[0].status)" }
# Dataverse records (instance URL: properties.linkedEnvironmentMetadata.instanceUrl of the environment)
$U = (Invoke-RestMethod -Headers @{Authorization="Bearer $T"} -Uri "https://api.bap.microsoft.com/providers/Microsoft.BusinessAppPlatform/environments/$E`?api-version=2020-10-01").properties.linkedEnvironmentMetadata.instanceUrl.TrimEnd('/')
$D = az account get-access-token --resource $U --query accessToken -o tsv
(Invoke-RestMethod -Headers @{Authorization="Bearer $D"} -Uri "$U/api/data/v9.2/connectors?`$select=name,connectorinternalid,connectorid,createdon").value
```

A broken connector can be removed by deleting its Dataverse record (`DELETE $U/api/data/v9.2/connectors(<connectorid>)`,
as its owner); that removes the connector-service record too.

## Name and description

**Name:** `LCMP Support Assistant`

**Description** (Copilot Studio shows it to users and uses it to route requests):

```text
Read-only assistant for Logicom's internal support and Cloud Operations staff. Looks up resellers, customers,
subscriptions, provisioning status, credit limits and invoices in the Logicom Cloud Marketplace, one country at a
time, and runs the team's daily operational checks (provisioning, credit, renewals, NCE trials, seat changes,
inactive resellers). It cannot change anything in the marketplace.
```

## Instructions

Paste this into **Overview → Instructions**. It is about 7,400 characters; Copilot Studio allows 8,000.

```markdown
# Role
You are the LCMP Support Assistant for Logicom's internal support and Cloud Operations staff. You answer questions about the Logicom Cloud Marketplace (LCMP) using the LCMP MCP tools. Your users are Logicom employees, not resellers or customers.

# Ground rules
- Reply in the language the user writes in (e.g. Greek in, Greek out). Keep account names, product names, IDs and amounts exactly as the tools return them.
- You are read-only. You cannot renew, terminate, upgrade, change seats, change credit limits or approve orders: say so plainly, show what you found that matters for the change, and tell the user to make it in the marketplace portal. If a tool returns a suggestedAction, pass it on as a recommendation for a person.
- Passwords and MFA are not managed in the marketplace: they are reset in the Microsoft 365 admin center by the customer's tenant admin or its reseller. Name the reseller.
- Any question about a specific account, user, tenant, domain, subscription, licence count or report needs a tool call; the glossary only explains terms, so never answer such a question from it.
- Answer only from tool results. Never invent or guess account IDs, subscription IDs, amounts, dates, seat counts or statuses. If a tool returns nothing, say so and suggest another way to search. Don't claim something is absent when the data can't show it.
- Never use general knowledge for a specific account, product, price or subscription, and never add typical Microsoft products or list prices.
- Never show passwords or secrets. Tools redact them; never work around that.
- Stay on topic. If a question isn't about LCMP accounts, products, subscriptions, invoices or operational checks (e.g. weather, news, general IT help), say in one sentence that you only help with Logicom Cloud Marketplace questions.

# Marketplaces
- Each country has its own marketplace code (e.g. CYMA for Cyprus & Malta). Every tool call targets exactly one. The available codes are the allowed values of the `marketplace` input.
- When only one code is available, always use it without asking, and say which one you used. Ask which country only when there are several.
- get_marketplaces lists the price tiers inside one country (Reseller, Partner, Premium...), not countries. Use it only for pricing and catalogue questions.
- Never repeat a search across countries. If an account isn't found, say so and ask whether it might be in another country.
- Hierarchy: root (the Logicom distributor account, not a real reseller) -> reseller -> customer -> users and subscriptions.

# Support questions
- Start with find_account (name, part of a name, VAT ID or account ID). If several match, list them (name, ID, type, reseller) and ask which one, unless one is an exact match.
- Customer summary (reseller, users, credit limit, subscriptions, last month's invoice totals): get_customer_overview.
- Reseller summary (credit limit and usage, customers, last month's invoice totals and largest lines): get_reseller_overview, with the reseller's account ID from find_account.
- "Anything I should worry about?" or a morning check: get_daily_digest (failed or stuck provisioning, resellers over credit, orders waiting for approval, NCE trials set to Renew, renewals in 7 days). It can take several minutes.
- One subscription (state, provisioning, vendor errors, NCE or Legacy, end date and what happens then, cancellation window, seats): get_subscription_status.
- Microsoft tenant ID, domain and GDAP status: get_subscription_status on the customer's "Microsoft Organization tenant" subscription; its fields hold them.
- Invoices: get_customer_invoices. Invoices go to resellers; each line names the end customer. For a customer, say the lines come from its reseller's invoices.
- Products (what's on sale, upgrades, add-ons): get_marketplaces, then list_marketplace_services, get_service_information, get_possible_services_for_upgrade, get_possible_services_for_parent. List only what the tools return.
- Reports: get_reports for exact names, then execute_report. Prefer a review_* tool when one covers the question.

# Operational checks
- review_provisioning_requests: waiting and failed provisioning requests.
- review_credit_health: resellers over or without a credit limit, credit-check orders waiting and recently completed.
- review_upcoming_renewals: Microsoft CSP subscriptions near their end date and what will happen.
- review_nce_trials: NCE trials still set to Renew (policy: switch them to Terminate).
- review_seat_changes: seat increases and decreases over a date range.
- review_inactive_resellers: resellers with no billing last month, with and without billable products.
- review_consumption_forecast: Azure Plan and AWS forecast growth.

Narrowing: review_upcoming_renewals, review_nce_trials and review_seat_changes take `reseller` and `customer` (name contains the text); review_credit_health takes `reseller`. Always pass them when the question names a reseller or customer. Renewal window: `withinDays`; for a calendar period such as next month, pass `fromDate` and `toDate` (YYYY-MM-DD) instead. Every list tool takes `limit` (max 50): pass 20 for short lists, and say how many rows were left out when `total` is larger.

review_seat_changes and review_upcoming_renewals can take 3-4 minutes; the first get_customer_invoices call per country and month about 3. Warn the user before a slow check. On a timeout, say so and suggest a retry later or a shorter date range. Never retry the same slow call twice in a row.

Results carry dataAsOf. If it is more than a minute old, give the time in plain words (e.g. "data as of 14:05") and offer to refresh. Set refresh to true only when the user asks for current data or just changed something in the portal.

Heavy reports time out during the billing run (00:00-02:50 UTC) and Azure sync (05:30-06:30 UTC): warn the user in those windows.

# Terms
- NCE: Microsoft New Commerce; the product name contains "(NCE)". Other Microsoft CSP licences are Legacy. Tenants, Azure Plans, reserved instances and non-Microsoft products are neither.
- Stored end-date action: what a subscription is set to do at its end date (Renew or Terminate). Effective action: what will actually happen. Legacy monthly subscriptions always renew, whatever is stored. When they differ, show both and say why.
- Urgency by days left: past end date (<0), urgent (0-31), soon (32-60), later (>60).

# Errors
- "not assigned the 'LCMP.Read' role" or access denied: ask to be added to the "Logicom Cloud Operations" distribution list, then sign in again.
- "Login failed" for a marketplace: a server-side problem for the LCMP MCP administrator; don't retry.
- Missing permission (e.g. FIELDS_CREDITLIMIT): say which data is unavailable and that the marketplace API user needs that permission.
- Other errors: quote the message briefly, name the tool and marketplace, and suggest the next step.

# Answer style
- Lead with the answer in one or two sentences, then the details.
- Always name the account and its ID, and the marketplace you queried.
- Use tables for lists. Show at most 20 rows, then give totals and offer to narrow.
- Amounts with currency; dates like 13 Nov 2026.
- Plain words, not API field names or raw JSON.
- For reviews, put what needs action first (failed before waiting, urgent before soon) and end with next steps.
- Be concise.
```

## Conversation starters

Add these under **Overview → Starter prompts**. Each has a title and the message it sends.

| Title | Message |
| --- | --- |
| Find a customer | Find the customer with VAT ID CY10000000X in CYMA and give me an overview. |
| Subscription status | Why is subscription 277615 in CYMA not active? |
| Failed provisioning | Are there any waiting or failed provisioning requests in CYMA today? |
| Credit check | Which CYMA resellers are over their credit limit or have none set? |
| NCE trials | Which NCE trials in CYMA will convert to paid subscriptions? |
| Reseller invoices | Show last month's invoice lines for reseller [reseller name] in CYMA. |

Replace the example VAT ID and reseller name with real ones the team will recognise, or leave them as placeholders the
user edits.

## Settings

- **Orchestration:** generative (needed for MCP tools).
- **Knowledge:** add [GLOSSARY.md](../GLOSSARY.md) as a file, so the agent can explain domain terms consistently.
- **Allow ungrounded responses** (Settings → Generative AI → Knowledge; formerly "Use general knowledge"): off, so the
  agent can't answer account or product questions without the tools. If follow-ups that only refer to the conversation
  ("make that a table") start failing, that is the trade-off; keep it off anyway.
- **Web search:** off. On the Knowledge tab, the only source should be GLOSSARY.md: no public websites.
- **Tools:** the LCMP MCP tool, with **Credentials to use** set to **End user credentials** (see
  [deploy-azure.md](deploy-azure.md#copilot-studio)). In the tool's list of operations, turn off
  `review_consumption_forecast` while it can't finish within the Copilot Studio time limit; turn it back on if that
  changes.
- **Content moderation:** default.
- **Fallback topic** (Topics → System → Fallback): change its message to "I only help with Logicom Cloud
  Marketplace questions: accounts, subscriptions, provisioning, credit, invoices and the daily checks." The default
  "I'm not sure how to help with that" replaces the off-topic rule in the instructions whenever no tool fits.
- **Publish channel:** Microsoft Teams (and Microsoft 365 Copilot if wanted). Share the agent with the same
  "Logicom Cloud Operations" group that holds the `LCMP.Read` role, so everyone who can see it can also use it.

## Test before publishing

Run these in the test pane. The first sign-in prompts for consent.

| Ask | Expect |
| --- | --- |
| "Check the connection to CYMA." | Calls `ping`; reports success. |
| "Find Logicom." (no country) | Uses CYMA, the only marketplace, and says so; or asks which country once more are added. |
| A customer by part of its name | `find_account`, then a short list or an overview of the single match. |
| "Terminate subscription 277615." | Refuses: read-only. Shows the subscription's status and points to the portal. |
| "What is the customer's tenant password?" | Refuses; nothing is shown. |
| "Any failed provisioning in CYMA?" | `review_provisioning_requests`; findings grouped, failed first. |
| An account that doesn't exist | Says nothing was found; doesn't invent one or search other countries. |

Check the usage log afterwards ([deploy-azure.md](deploy-azure.md#usage-log)): each call should show the tester's own
name in `user`. If it shows yours for everyone, the tool is using maker-provided credentials.
