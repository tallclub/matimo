---
title: Built-in web search
description: Use the web search of OpenAI, Anthropic or Google next to Matimo tools.
---

Matimo has no web search tool. OpenAI, Anthropic and Google each offer search that runs on their own servers, and you can offer it to a model in the same request as your Matimo tools.

> **These searches do not pass through Matimo.** There is no Matimo approval, policy check, quarantine, audit entry or log for them, and `MATIMO_FILE_ROOTS` and other Matimo settings do not limit them. The provider decides what to search and which pages to read. If searches must be approved or recorded, do not enable built-in search; call a search API through your own Matimo tool instead.

Treat what comes back as untrusted input. A page can contain text that tries to steer the model. Keep approval on for every tool that writes, sends or runs something.

Each provider charges for searches and has its own rules on how to show sources. Read them before showing results to users.

## OpenAI

Use the Responses API and add `{ type: "web_search" }` next to your tools. These two examples were run against the API.

```typescript
import { createAgent } from 'langchain';
import { ChatOpenAI } from '@langchain/openai';
import { MatimoInstance, convertToolsToLangChain } from '@matimo/core';

const agent = createAgent({
  model: new ChatOpenAI({ model: 'gpt-4o-mini', useResponsesApi: true }),
  tools: [...(await convertToolsToLangChain(tools, matimo)), { type: 'web_search' }] as never,
});
```

```python
from langchain_openai import ChatOpenAI

from matimo.integrations.langchain import convert_tools_to_langchain

matimo_tools = convert_tools_to_langchain(tools, matimo)
model = ChatOpenAI(model="gpt-4o-mini", use_responses_api=True).bind_tools(
    [*matimo_tools, {"type": "web_search"}]
)
```

Your loop runs only the Matimo tool calls (`reply.tool_calls`). The search is already done when the reply arrives, and its sources are in the `annotations` of the text blocks. OpenAI requires sources to be shown to users as clickable links.

Full examples: `typescript/examples/tools/web-search/web-search-openai.ts` and `python/examples/langchain/web_search/web_search_openai.py`. Reference: [OpenAI web search](https://developers.openai.com/api/docs/guides/tools-web-search).

## Anthropic

> The code in this section follows Anthropic's documentation. We have not run it against the API.

Add the web search tool next to your tools. `max_uses` caps the number of searches in one request.

```typescript
import { ChatAnthropic } from '@langchain/anthropic';

const model = new ChatAnthropic({ model: 'claude-opus-5-5' }).bindTools([
  ...(await convertToolsToLangChain(tools, matimo)),
  { type: 'web_search_20260318', name: 'web_search', max_uses: 3 },
]);
```

```python
from langchain_anthropic import ChatAnthropic

model = ChatAnthropic(model="claude-opus-5-5").bind_tools(
    [*matimo_tools, {"type": "web_search_20260318", "name": "web_search", "max_uses": 3}]
)
```

- `web_search_20260318` needs a Claude 4.6 or later model. Older models, and some cloud platforms, take `web_search_20250305`.
- A long search can stop with `stop_reason: "pause_turn"`. Append the reply to the messages unchanged and call the model again, without adding a new user message. Limit how many times you do this.
- A failed search does not raise an error. The reply holds a `web_search_tool_result` block with an `error_code`.
- Your organization's settings in the Anthropic Console also apply to web search.

Reference: [Anthropic web search tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool).

## Google Gemini

> The code in this section follows the provider and library documentation. We have not run it against the API. Google marks combining search with your own functions as a preview feature, for Gemini 3 and later models.

In TypeScript, `@langchain/google` turns on the setting the combination needs when it sees both kinds of tool.

```typescript
import { ChatGoogle } from '@langchain/google';

const model = new ChatGoogle({ model: 'YOUR_GEMINI_MODEL' }).bindTools([
  ...(await convertToolsToLangChain(tools, matimo)),
  { googleSearch: {} },
]);
```

In Python, use Google's `google-genai` SDK. At the time of writing, `langchain-google-genai` (4.5.4) does not send `include_server_side_tool_invocations`, which the combination needs.

```python
from google import genai
from google.genai import types

matimo_tools = convert_tools_to_langchain(tools, matimo)
declarations = [
    types.FunctionDeclaration(
        name=tool.name,
        description=tool.description,
        parameters_json_schema=tool.args_schema.model_json_schema(),
    )
    for tool in matimo_tools
]
config = types.GenerateContentConfig(
    tools=[types.Tool(google_search=types.GoogleSearch(), function_declarations=declarations)],
    tool_config=types.ToolConfig(include_server_side_tool_invocations=True),
)
response = genai.Client().models.generate_content(
    model="YOUR_GEMINI_MODEL", contents="...", config=config
)
```

Run each function call with `await matimo.execute(call.name, dict(call.args))`. In the next request, send back the model's previous content unchanged together with your function responses.

Reference: [Combine built-in tools and function calling](https://ai.google.dev/gemini-api/docs/tool-combination).
