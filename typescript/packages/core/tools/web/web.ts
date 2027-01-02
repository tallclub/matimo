#!/usr/bin/env node
/**
 * Web Tool - Fetch web content from URLs with flexible HTTP methods
 * Function-type tool: Exports default async function
 */

import axios, { AxiosRequestConfig, AxiosError } from 'axios';
import {
  MatimoError,
  ErrorCode,
  isBlockedUrl,
  ssrfHttpAgent,
  ssrfHttpsAgent,
  ssrfBeforeRedirect,
} from '@matimo/core/runtime';

interface WebParams {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeout?: number;
  followRedirects?: boolean;
  parseJson?: boolean;
  maxSize?: number;
}

interface WebResult {
  success: boolean;
  url: string;
  statusCode: number;
  statusText: string;
  contentType: string;
  content: unknown;
  headers: Record<string, unknown>;
  size: number;
  duration: number;
  redirects?: string[];
}

/**
 * Turn the received bytes into the value axios would return by default: UTF-8 text without a
 * byte order mark, parsed when it is valid JSON. axios skips these steps for `arraybuffer`.
 */
function decodeBody(bytes: Buffer): unknown {
  const text = bytes.toString('utf8').replace(/^\uFEFF/, '');
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Fetch URL and return response with optional JSON parsing
 */
export default async function webTool(params: WebParams): Promise<WebResult> {
  const {
    url,
    method = 'GET',
    headers,
    body,
    timeout = 30000,
    followRedirects = true,
    parseJson = true,
    maxSize = 10485760,
  } = params;

  const startTime = Date.now();

  // Validate required parameter
  if (!url) {
    throw new MatimoError('Missing required parameter', ErrorCode.INVALID_PARAMETER, {
      reason: 'url is required',
    });
  }

  // Validate URL
  try {
    new URL(url);
  } catch {
    throw new MatimoError('Invalid URL', ErrorCode.INVALID_PARAMETER, {
      url,
      reason: 'URL must be valid http or https',
    });
  }

  if (isBlockedUrl(url, true)) {
    throw new MatimoError('URL targets a blocked internal address', ErrorCode.POLICY_DENIED, {
      url,
      reason: 'localhost, private, link-local and metadata addresses are not reachable',
    });
  }

  const requestConfig: AxiosRequestConfig = {
    method: method.toUpperCase() || 'GET',
    url,
    timeout,
    maxContentLength: maxSize,
    maxBodyLength: maxSize,
    // The size is only known before decoding. Content-Length cannot replace it: it is missing from
    // chunked responses and gives the compressed size of compressed ones.
    responseType: 'arraybuffer',
    headers: {
      'User-Agent': 'Matimo/1.0 (AI Agent Tool SDK)',
      Accept: 'application/json, text/plain, text/html, */*',
      ...(headers || {}),
    },
    validateStatus: () => true, // Don't throw on any status code
    httpAgent: ssrfHttpAgent,
    httpsAgent: ssrfHttpsAgent,
    beforeRedirect: ssrfBeforeRedirect,
  };

  if (body && ['POST', 'PUT', 'PATCH'].includes(method.toUpperCase())) {
    requestConfig.data = body;
  }

  if (!followRedirects) {
    requestConfig.maxRedirects = 0;
  }

  try {
    const response = await axios.request(requestConfig);
    // axios returns a Buffer in Node, so this does not copy a large body.
    const bytes = Buffer.isBuffer(response.data) ? response.data : Buffer.from(response.data ?? '');
    const data = decodeBody(bytes);
    let content: unknown = data;

    // Try to parse JSON if requested and content-type suggests JSON
    const contentType = response.headers['content-type'];
    if (parseJson && typeof contentType === 'string' && contentType.includes('application/json')) {
      try {
        if (typeof data === 'string') {
          content = JSON.parse(data);
        } else {
          content = data;
        }
      } catch {
        // If JSON parsing fails, keep original content
        content = data;
      }
    }

    const result: WebResult = {
      success: response.status >= 200 && response.status < 300,
      url,
      statusCode: response.status,
      statusText: response.statusText || '',
      contentType: (response.headers['content-type'] as string) || 'unknown',
      content,
      headers: response.headers,
      size: bytes.length,
      duration: Date.now() - startTime,
    };

    return result;
  } catch (error) {
    const axiosError = error as AxiosError;
    throw new MatimoError('HTTP request failed', ErrorCode.NETWORK_ERROR, {
      url,
      statusCode: axiosError.response?.status,
      statusText: axiosError.response?.statusText,
      originalError: axiosError.message,
    });
  }
}
