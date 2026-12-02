H='Content-Type: application/json'; S="X-Webhook-Secret: webhook-secret-for-test-0123456789"; B=http://127.0.0.1:5799/webhook
c() { curl -s -o /tmp/r.json -w "%{http_code}" -X POST "$B/$1" -H "$H" "${@:2}"; echo " $(cat /tmp/r.json)"; }
echo "1 slots, no secret          -> expect 403:"; c safi-slots -d '{"from":"2026-12-08","to":"2026-12-10"}'
echo "2 slots, wrong secret       -> expect 403:"; c safi-slots -H "X-Webhook-Secret: nope" -d '{"from":"2026-12-08","to":"2026-12-10"}'
echo "3 slots, valid              -> expect 200 + slots:"; c safi-slots -H "$S" -d '{"event_slug":"intro-call","from":"2026-12-08","to":"2026-12-10","tz":"America/New_York"}'
echo "4 slots, bad date           -> expect 400:"; c safi-slots -H "$S" -d '{"from":"8 Dec","to":"2026-12-10"}'
BOOK='{"idempotency_key":"k-123","event_type_slug":"intro-call","start_at":"2026-12-08T15:00:00Z","name":"Alice","email":"caller-13465550101@phone.invalid","phone":"+13465550101","timezone":"America/New_York"}'
echo "5 book, valid               -> expect 201 ok:true replayed:false:"; c safi-book -H "$S" -d "$BOOK"
echo "6 book, same key again      -> expect 200 ok:true replayed:true same id:"; c safi-book -H "$S" -d "$BOOK"
echo "7 book, other key same slot -> expect 409 ok:false:"; c safi-book -H "$S" -d "${BOOK/k-123/k-456}"
echo "8 book, no idempotency key  -> expect 400, Calnode not called:"; c safi-book -H "$S" -d "${BOOK/\"idempotency_key\":\"k-123\",/}"
echo "9 outbound, valid           -> expect 200 provider_call_id:"; c safi-outbound -H "$S" -d '{"approval_guid":"a1","from":"+13203724031","to":"+13465550199","texml_app_id":"3104801469388293832","assistant_id":"assistant-x"}'
echo "10 outbound, bad number     -> expect 400, Telnyx not called:"; c safi-outbound -H "$S" -d '{"approval_guid":"a1","from":"+13203724031","to":"12345","texml_app_id":"3104801469388293832","assistant_id":"assistant-x"}'
echo "11 outbound, no approval    -> expect 400:"; c safi-outbound -H "$S" -d '{"from":"+13203724031","to":"+13465550199","texml_app_id":"3104801469388293832","assistant_id":"assistant-x"}'
echo "Calnode saw:"; curl -s http://127.0.0.1:47100/_seen
