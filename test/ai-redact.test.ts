import { describe, expect, it } from 'vitest';
import {
  REDACTED,
  redactBodyText,
  redactCaptureDetail,
  redactCaptureSummary,
  redactHar,
  redactHeaders,
  redactInlineSecrets,
  redactJsonValue,
  redactUrl
} from '../src/ai/redact';

describe('capture redaction', () => {
  it('redacts sensitive query params and userinfo without dropping other params', () => {
    const url = 'https://mp.weixin.qq.com/debug/geta8key?newticket=secret123&os=win&token=abc&_r=0.5';
    const out = redactUrl(url);
    expect(out).toContain(`newticket=${REDACTED}`);
    expect(out).toContain(`token=${REDACTED}`);
    expect(out).toContain('os=win');
    expect(out).toContain('_r=0.5');
    expect(out).not.toContain('secret123');
    expect(redactUrl('http://user:pass@example.com/a')).toContain(REDACTED);
  });

  it('redacts sensitive headers case-insensitively and keeps original intact', () => {
    const headers = { Cookie: 'Hm_lvt=1', Authorization: 'Bearer x', 'X-Custom': 'ok' };
    const out = redactHeaders(headers);
    expect(out).toEqual({ Cookie: REDACTED, Authorization: REDACTED, 'X-Custom': 'ok' });
    expect(headers.Cookie).toBe('Hm_lvt=1');
  });

  it('redacts nested JSON body fields and inline secrets', () => {
    const body = JSON.stringify({
      bean: { uid: 'u1', nickName: 'alice', platform: 'windows' },
      ext: '{"nickName":"bob","id":"1"}'
    });
    const out = String(redactBodyText(body, 'application/json'));
    expect(out).not.toContain('u1');
    expect(out).not.toContain('alice');
    expect(out).toContain('windows');
    expect(JSON.parse(out).bean.uid).toBe(REDACTED);
    expect(redactJsonValue({ password: '123', ok: true })).toEqual({ password: REDACTED, ok: true });
    expect(redactBodyText('token=abc123&foo=bar', 'text/plain')).toBe(`token=${REDACTED}&foo=bar`);
  });

  it('redacts capture detail fields', () => {
    const detail = {
      url: 'https://api.example.com/x?token=abc',
      reqHeaders: { cookie: 'a=1', 'x-trace': 't' },
      reqBody: '{"password":"p","keep":1}',
      resBody: '{"uid":"u","ok":true}'
    };
    const out = redactCaptureDetail(detail);
    expect(out.url).not.toContain('abc');
    expect(out.reqHeaders).toEqual({ cookie: REDACTED, 'x-trace': 't' });
    expect(out.reqBody).not.toContain('"p"');
    expect(out.resBody).not.toContain('"u"');
    expect(detail.reqHeaders.cookie).toBe('a=1');
  });

  it('redacts HAR 1.2 entries without mutating input', () => {
    const har = {
      log: {
        entries: [{
          request: {
            url: 'https://a.com/api?newticket=t1&os=win',
            headers: [{ name: 'cookie', value: 'Hm=1' }, { name: 'accept', value: '*/*' }],
            queryString: [{ name: 'newticket', value: 't1' }, { name: 'os', value: 'win' }],
            postData: { mimeType: 'application/json', text: '{"login_id":"abc","scene":1}' }
          },
          response: {
            headers: [{ name: 'set-cookie', value: 'sid=1' }],
            content: { mimeType: 'text/plain', text: '{"token":"xyz","ok":true}' }
          }
        }]
      }
    };
    const out = redactHar(har) as typeof har;
    const entry = out.log.entries[0];
    expect(entry.request.url).not.toContain('t1');
    expect(entry.request.headers[0].value).toBe(REDACTED);
    expect(entry.request.headers[1].value).toBe('*/*');
    expect(entry.request.queryString[0].value).toBe(REDACTED);
    expect(entry.request.queryString[1].value).toBe('win');
    expect(entry.request.postData.text).not.toContain('abc');
    expect(entry.response.headers[0].value).toBe(REDACTED);
    expect(entry.response.content.text).not.toContain('xyz');
    expect(har.log.entries[0].request.headers[0].value).toBe('Hm=1');
  });
});

describe('redaction hardening regressions', () => {
  it('redacts numeric and non-string sensitive JSON values', () => {
    expect(redactJsonValue({ uid: 12345, account_id: 987654321, token: 'abc', ok: true })).toEqual({
      uid: REDACTED, account_id: REDACTED, token: REDACTED, ok: true
    });
  });

  it('redacts full Authorization credentials including auth schemes in plain text', () => {
    expect(redactInlineSecrets('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret'))
      .toBe(`Authorization: ${REDACTED}`);
    expect(redactInlineSecrets('"authorization": "Basic dXNlcjpwYXNz"'))
      .toBe(`"authorization": "${REDACTED}"`);
  });

  it('redacts every HAR cookie value regardless of cookie name', () => {
    const out = redactHar({
      log: { entries: [{ request: { url: 'https://a.com', cookies: [
        { name: 'JSESSIONID', value: 's3cr3t' },
        { name: 'PHPSESSID', value: 'p1' },
        { name: 'sid', value: 's2' }
      ] } }] }
    }) as { log: { entries: Array<{ request: { cookies: Array<{ value: string }> } }> } };
    expect(out.log.entries[0].request.cookies.map((cookie) => cookie.value)).toEqual([REDACTED, REDACTED, REDACTED]);
  });

  it('redacts double-encoded JSON string bodies', () => {
    const body = JSON.stringify({ ext: '{"nickName":"bob","token":"abc"}' });
    const out = String(redactBodyText(body, 'application/json'));
    expect(out).not.toContain('bob');
    expect(out).not.toContain('abc');
    expect(JSON.parse(out).ext).toContain(REDACTED);
  });

  it('does not over-redact unrelated keys ending with a sensitive word', () => {
    expect(redactInlineSecrets('status_code=200; error_code:500')).toBe('status_code=200; error_code:500');
  });

  it('redacts upstreamUrl and binary bodies in summaries and details', () => {
    const summary = redactCaptureSummary({
      url: 'https://a.com/?token=abc',
      upstreamUrl: 'https://b.com/?skey=xyz',
      path: '/p?ticket=t1'
    });
    expect(summary.url).not.toContain('abc');
    expect(summary.upstreamUrl).not.toContain('xyz');
    expect(summary.path).not.toContain('t1');
    const detail = redactCaptureDetail({
      url: 'https://a.com/',
      upstreamUrl: 'https://b.com/?token=xyz',
      reqBase64: 'AAAA',
      resBase64: 'BBBB'
    });
    expect(detail.upstreamUrl).not.toContain('xyz');
    expect(detail.reqBase64).toBe(REDACTED);
    expect(detail.resBase64).toBe(REDACTED);
  });
});
