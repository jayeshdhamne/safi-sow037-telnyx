'use strict';
/**
 * Delivery targets for admitted History events:
 *   NATS JetStream  -> stream SAFI_TELEPHONY, subject safi.telephony.<event_type>
 *   S3              -> s3://<bucket>/history/<YYYY>/<MM>/<DD>/<logical_seq>_<event_guid>.json
 * S3 uses the EC2 instance's IAM role (no keys anywhere).
 */
const { connect: natsConnect, StringCodec } = require('nats');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');

function create(settings) {
  const sc = StringCodec();
  let nc = null;
  let js = null;

  async function ensureNats() {
    if (js && nc && !nc.isClosed()) return js;
    nc = await natsConnect({ servers: settings.nats.url, timeout: 3000, maxReconnectAttempts: -1 });
    const jsm = await nc.jetstreamManager();
    try {
      await jsm.streams.info(settings.nats.stream);
    } catch {
      await jsm.streams.add({ name: settings.nats.stream, subjects: [`${settings.nats.subjectPrefix}.>`], max_age: 30 * 24 * 3600 * 1e9 });
    }
    js = nc.jetstream();
    return js;
  }

  const s3 = new S3Client({ region: settings.s3.region });

  return {
    async nats(record) {
      const j = await ensureNats();
      const subject = `${settings.nats.subjectPrefix}.${record.event_type.replace(/[^A-Za-z0-9_-]/g, '_')}`;
      // msgID = event_guid: JetStream drops a re-publish of the same event (dedupe window)
      await j.publish(subject, sc.encode(JSON.stringify(record)), { msgID: record.event_guid });
    },
    async s3(record) {
      const d = new Date(record.occurred_at);
      const key = `history/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}/${record.logical_seq}_${record.event_guid}.json`;
      await s3.send(new PutObjectCommand({
        Bucket: settings.s3.bucket,
        Key: key,
        Body: JSON.stringify(record, null, 2),
        ContentType: 'application/json',
        ServerSideEncryption: 'AES256',
      }));
      return key;
    },
    async natsHealthy() {
      try { await ensureNats(); return true; } catch { return false; }
    },
    async close() { if (nc) await nc.close(); },
  };
}

module.exports = { create };
