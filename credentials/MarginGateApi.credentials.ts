// MarginGate credential: the MarginGate key plus the user's own provider key.
// The provider key is forwarded for each call and never stored by MarginGate.
import type {
	IAuthenticateGeneric,
	Icon,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

export class MarginGateApi implements ICredentialType {
	name = 'marginGateApi';

	displayName = 'MarginGate API';

	icon: Icon = { light: 'file:margingate.svg', dark: 'file:margingate.dark.svg' };

	documentationUrl = 'https://margingate.dev/guides/n8n';

	properties: INodeProperties[] = [
		{
			displayName: 'MarginGate Key',
			name: 'marginGateKey',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			placeholder: 'mg_live_…',
			description: 'From app.margingate.dev → API keys',
		},
		{
			displayName: 'Provider API Key',
			name: 'providerKey',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			description:
				'Your own OpenAI, Anthropic, Gemini, DeepSeek, xAI or Mistral key. Sent with each call, never stored by MarginGate.',
		},
		{
			displayName: 'Gateway URL',
			name: 'url',
			type: 'string',
			default: 'https://api.margingate.dev',
		},
	];

	// n8n attaches the MarginGate key to every request made with this credential.
	// The provider key is not attached here: it is sent only where a provider
	// call needs it (the model list and the Chat Model's calls).
	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: { headers: { 'X-MarginGate-Key': '={{ $credentials.marginGateKey }}' } },
	};

	// n8n's "Test" button: list the models this key may use.
	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{ $credentials.url.replace(/\\/+$/, "") }}',
			url: '/v1/models',
			headers: {
				Authorization: '=Bearer {{ $credentials.providerKey }}',
				'X-MarginGate-Key': '={{ $credentials.marginGateKey }}',
			},
		},
	};
}
