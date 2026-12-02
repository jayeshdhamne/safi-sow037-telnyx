'use strict';
/**
 * Model calls go ONLY through LiteLLM (the ProxyAI-equivalent gateway) with the
 * app's limited virtual key. The model alias is fixed in deploy/litellm/config.yaml;
 * there is no runtime model switching.
 */
const axios = require('axios');

function create(settings) {
  const http = axios.create({
    baseURL: settings.litellm.url,
    timeout: 45000,
    headers: { Authorization: `Bearer ${settings.litellm.appKey}`, 'Content-Type': 'application/json' },
  });

  return {
    model: settings.litellm.model,
    async chat(messages, { tools, temperature = 0.2, maxTokens = 700 } = {}) {
      const body = { model: settings.litellm.model, messages, temperature, max_tokens: maxTokens };
      if (tools && tools.length) body.tools = tools;
      const r = await http.post('/v1/chat/completions', body);
      return r.data?.choices?.[0]?.message || { role: 'assistant', content: '' };
    },
    async healthy() {
      try {
        const r = await axios.get(`${settings.litellm.url}/health/liveliness`, { timeout: 3000 });
        return r.status === 200;
      } catch { return false; }
    },
  };
}

module.exports = { create };
