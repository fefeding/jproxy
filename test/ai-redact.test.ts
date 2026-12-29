import { describe, expect, it } from 'vitest';
import {
  REDACTED,
  redactBodyText,
  redactCaptureDetail,
  redactHar,
  redactHeaders,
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
