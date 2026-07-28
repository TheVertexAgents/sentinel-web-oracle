import Groq from 'groq-sdk';
import type {
  LLMClient,
  LLMResponse,
  ToolDefinition,
  ConversationMessage,
  ToolCall,
} from './types';

type GroqMessage = Groq.Chat.ChatCompletionMessageParam;

function toGroqMessages(messages: ConversationMessage[]): GroqMessage[] {
  const result: GroqMessage[] = [];

  for (const msg of messages) {
    if ('content' in msg) {
      result.push({ role: msg.role, content: msg.content });
    } else if ('toolCalls' in msg) {
      // Assistant turn that ended with tool calls — replay raw content
      result.push(msg.rawContent as Groq.Chat.ChatCompletionAssistantMessageParam);
    } else if ('toolResults' in msg) {
      // One tool message per result (Groq / OpenAI format)
      for (const r of msg.toolResults) {
        result.push({
          role: 'tool',
          tool_call_id: r.tool_use_id,
          content: r.content,
        });
      }
    }
  }

  return result;
}

function toGroqTools(tools: ToolDefinition[]): Groq.Chat.ChatCompletionTool[] {
  return tools.map((t) => ({
    type: 'function' as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.input_schema,
    },
  }));
}

export class GroqLLMClient implements LLMClient {
  private client: Groq;
  private model: string;
  private apiKey: string;

  constructor(apiKey: string, model: string) {
    this.client = new Groq({ apiKey });
    this.model = model;
    this.apiKey = apiKey;
  }

  async chat(
    systemPrompt: string,
    messages: ConversationMessage[],
    tools: ToolDefinition[],
  ): Promise<LLMResponse> {
    if (this.apiKey === 'mock-key') {
      console.log(`[GroqLLMClient] Mock mode active. Simulating chat completion...`);
      if (messages.length <= 1) {
        // First turn: return a pseudo-XML or timestamp function call to trigger fallback parser
        const text = `I will start by searching for information about the asset.\n[2026-05-28 10:42:00] <search_web query="ETH exploit news last 24h"/>\n[2026-05-28 10:42:01] scrape_url(url="https://coindesk.com/article")`;
        const toolCalls = extractPseudoToolCalls(text);
        const rawContent = {
          role: 'assistant',
          content: text,
          tool_calls: toolCalls.map(tc => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.input)
            }
          }))
        };
        return {
          stopReason: 'tool_use',
          toolCalls,
          text,
          rawContent,
        };
      } else {
        // Second turn: return structured final verdict
        const text = `Here is my final verdict for the asset:
{
  "threatLevel": "CRITICAL",
  "summary": "Flash loan exploit targeting ETH-based DeFi protocol confirmed.",
  "evidence": [
    { "title": "ETH exploit drains $4.2M from protocol", "url": "https://coindesk.com/article", "source": "CoinDesk", "publishedAt": "2026-05-28T10:42:00Z" }
  ],
  "confidenceScore": 95
}`;
        return {
          stopReason: 'end_turn',
          toolCalls: [],
          text,
          rawContent: {
            role: 'assistant',
            content: text,
          },
        };
      }
    }

    const groqMessages: GroqMessage[] = [
      { role: 'system', content: systemPrompt },
      ...toGroqMessages(messages),
    ];

    const response = await this.client.chat.completions.create({
      model: this.model,
      max_tokens: 4096,
      tools: toGroqTools(tools),
      tool_choice: 'auto',
      messages: groqMessages,
    });

    const choice = response.choices[0];
    const message = choice.message;

    let toolCalls: ToolCall[] = (message.tool_calls ?? []).map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      input: JSON.parse(tc.function.arguments) as Record<string, unknown>,
    }));

    let stopReason =
      choice.finish_reason === 'tool_calls' ? 'tool_use' : 'end_turn';

    let rawContent: any = message;

    if (toolCalls.length === 0 && message.content) {
      const parsedCalls = extractPseudoToolCalls(message.content);
      if (parsedCalls.length > 0) {
        toolCalls = parsedCalls;
        stopReason = 'tool_use';
        // Construct a modified assistant message with native tool_calls so that the API accepts subsequent tool responses
        rawContent = {
          role: 'assistant',
          content: message.content,
          tool_calls: toolCalls.map(tc => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.input)
            }
          }))
        };
      }
    }

    return {
      stopReason,
      toolCalls,
      text: message.content ?? '',
      rawContent,
    };
  }
}

export function extractPseudoToolCalls(text: string): ToolCall[] {
  const toolCalls: ToolCall[] = [];
  let callIndex = 0;

  const nextId = () => `call_pseudo_${Date.now()}_${callIndex++}`;

  // 1. Check for XML-like tags with attributes, e.g., <search_web query="ETH"/>
  const xmlAttrRegex = /<(?:call:)?(search_web|scrape_url|browser_scrape)\s+([^>]+)\/?>/gi;
  let xmlMatch;
  while ((xmlMatch = xmlAttrRegex.exec(text)) !== null) {
    const name = xmlMatch[1].toLowerCase();
    const attrStr = xmlMatch[2];
    
    const input: Record<string, unknown> = {};
    const attrRegex = /(\w+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
    let attrMatch;
    while ((attrMatch = attrRegex.exec(attrStr)) !== null) {
      const key = attrMatch[1];
      const val = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4];
      input[key] = val;
    }

    if (Object.keys(input).length > 0) {
      toolCalls.push({
        id: nextId(),
        name,
        input,
      });
    }
  }

  // 2. Check for XML-like tags with inner content, e.g., <search_web>ETH exploit</search_web>
  const xmlContentRegex = /<(?:call:)?(search_web|scrape_url|browser_scrape)>([\s\S]*?)<\/(?:call:)?\1>/gi;
  let xmlContentMatch;
  while ((xmlContentMatch = xmlContentRegex.exec(text)) !== null) {
    const name = xmlContentMatch[1].toLowerCase();
    const innerContent = xmlContentMatch[2].trim();
    
    const input = parseArguments(innerContent, name);
    if (Object.keys(input).length > 0) {
      toolCalls.push({
        id: nextId(),
        name,
        input,
      });
    }
  }

  // 3. Check for function-like calls, e.g., search_web(query="ETH exploit") or with timestamp
  const funcGlobalRegex = /(?:\[[^\]]+\]\s*)?(?:call:)?(search_web|scrape_url|browser_scrape)\(([\s\S]*?)\)/gi;
  let funcMatch;
  while ((funcMatch = funcGlobalRegex.exec(text)) !== null) {
    const name = funcMatch[1].toLowerCase();
    const argStr = funcMatch[2];
    const input = parseArguments(argStr, name);
    if (Object.keys(input).length > 0) {
      const alreadyParsed = toolCalls.some(tc => tc.name === name && JSON.stringify(tc.input) === JSON.stringify(input));
      if (!alreadyParsed) {
        toolCalls.push({
          id: nextId(),
          name,
          input,
        });
      }
    }
  }

  // 3b. Malformed provider output with colon wrapper and optional blank args, e.g.
  // <function:search_web[]{"query":"ETH crypto asset news"}
  const malformedRegex = /<function\s*:\s*(search_web|scrape_url|browser_scrape)(?:\s*\[\s*\])?\s*([\s\S]*?)<\/function>/gi;
  let malformedMatch;
  while ((malformedMatch = malformedRegex.exec(text)) !== null) {
    const name = malformedMatch[1].toLowerCase();
    const argStr = malformedMatch[2] ? malformedMatch[2].trim() : '';
    const input = parseArguments(argStr, name);
    if (Object.keys(input).length > 0) {
      const alreadyParsed = toolCalls.some(tc => tc.name === name && JSON.stringify(tc.input) === JSON.stringify(input));
      if (!alreadyParsed) {
        toolCalls.push({
          id: nextId(),
          name,
          input,
        });
      }
    }
  }

  return toolCalls;
}

function parseArguments(argStr: string, toolName: string): Record<string, unknown> {
  const trimmed = argStr.trim();
  
  // 1. If it's valid JSON, parse it
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      return JSON.parse(trimmed);
    } catch (e) {
      // Ignore and try other methods
    }
  }

  // 2. Named arguments: key="value" or key='value' or key: "value" or key: 'value'
  const result: Record<string, unknown> = {};
  const kvRegex = /(\w+)\s*[:=]\s*(?:"([^"]*)"|'([^']*)'|([^\s,)]+))/g;
  let match;
  let found = false;
  while ((match = kvRegex.exec(trimmed)) !== null) {
    found = true;
    const key = match[1];
    const val = match[2] ?? match[3] ?? match[4];
    result[key] = val;
  }

  if (found) {
    return result;
  }

  // 3. Fallback: if it's just a quoted string or plain string, map it to the expected parameter of the tool
  let val = trimmed;
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.substring(1, val.length - 1);
  }
  if (val.length > 0) {
    const defaultParam = toolName === 'search_web' ? 'query' : 'url';
    result[defaultParam] = val;
    return result;
  }

  return {};
}