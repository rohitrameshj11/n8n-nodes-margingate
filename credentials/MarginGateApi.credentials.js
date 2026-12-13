"use strict";
// MarginGate credential: the MarginGate key plus the user's own provider key.
// The provider key is forwarded for each call and never stored by MarginGate.
Object.defineProperty(exports, "__esModule", { value: true });
exports.MarginGateApi = void 0;

class MarginGateApi {
  constructor() {
    this.name = "marginGateApi";
    this.displayName = "MarginGate API";
    this.documentationUrl = "https://margingate.dev/guides/n8n";
    this.properties = [
      {
        displayName: "MarginGate Key",
        name: "marginGateKey",
        type: "string",
        typeOptions: { password: true },
        required: true,
        default: "",
        placeholder: "mg_live_…",
        description: "From app.margingate.dev → API keys",
      },
      {
        displayName: "Provider API Key",
        name: "providerKey",
        type: "string",
        typeOptions: { password: true },
        required: true,
        default: "",
        description: "Your own OpenAI, DeepSeek, xAI or Mistral key. Sent with each call, never stored by MarginGate.",
      },
      {
        displayName: "Gateway URL",
        name: "url",
        type: "string",
        default: "https://api.margingate.dev",
      },
    ];
    // n8n attaches the MarginGate key to every request made with this credential.
    // The provider key is not attached here: it is sent only where a provider
    // call needs it (the model list and the Chat Model's calls).
    this.authenticate = {
      type: "generic",
      properties: { headers: { "X-MarginGate-Key": "={{ $credentials.marginGateKey }}" } },
    };
    // n8n's "Test" button: list the models this key may use.
    this.test = {
      request: {
        baseURL: '={{ $credentials.url.replace(/\\/+$/, "") }}',
        url: "/v1/models",
        headers: {
          Authorization: "=Bearer {{ $credentials.providerKey }}",
          "X-MarginGate-Key": "={{ $credentials.marginGateKey }}",
        },
      },
    };
  }
}
exports.MarginGateApi = MarginGateApi;
