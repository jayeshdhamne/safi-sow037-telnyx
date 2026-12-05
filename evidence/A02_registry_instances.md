# A02_registry_instances

**Verdict:** PASS

```text
Date: 2026-12-04T19:07:06.007Z
Template: urn:safi:template:telephone-agent:root:v1
Template GUID: 42932641-f9d5-4469-aa3c-9f1a9118d731
Template SHA-256: 5734bd9813fc93a0dc465e6b3727fafd06940169a6e7bb8f5b21c891532a3066
Office GUID: cd343caf-363d-4094-a207-8393e235c7ec
Instance 1 GUID: f85e3ce6-c0d4-4cf1-95fa-fb5c460ebdfc (assistant-6cbc639c-8bf6-4815-ae77-e9ca048e2271, ACTIVE)
Instance 2 GUID: 2f263221-c144-4efd-accf-4ae8aa52af21 (assistant-58e9db96-c795-4b41-9b1c-7da5c797872c, INACTIVE)
Live rejections verified:
- Bad schema: BAD_TEMPLATE: template has no id
- Missing binding: BINDING_REJECTED: Missing source JSONPointer path: /Missing/Path
- Cross-owner office: 403 CROSS_OWNER_DENIED
- Duplicate assistant: 409 DUPLICATE_REGISTRATION
```
