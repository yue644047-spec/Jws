export type MessageSignals = {
  sensitive: boolean;
  verificationCode?: { value: string; validUntil: number };
  pickupCode?: string;
};

/** Conservative local extraction: a number alone is not a verification code. */
export function analyzeMessage(text: string, title: string, createdAt: number): MessageSignals {
  const content = (title + '\n' + text).slice(0, 201000);
  const keyword = '(?:验证码|校验码|动态密码|动态码|一次性密码|\\b(?:verification|security|login|authentication)\\s+code\\b|\\bone[- ]time\\s+(?:password|passcode|code)\\b|\\bOTP\\b)';
  const after = new RegExp(keyword + '[\\s:：=【\\[（(]*(?:为|是|is)?[\\s:：=【\\[（(]*([A-Z0-9]{4,8})(?![A-Z0-9])', 'gi');
  const before = new RegExp('(?<![A-Z0-9])([A-Z0-9]{4,8})(?![A-Z0-9])[ \\t:：】\\]）)]*(?:为|是|is)?[ \\t]*(?:您的|本次)?(?:登录|支付)?(?:your[ \\t]+)?' + keyword, 'gi');
  const candidates = new Set<string>();
  for (const pattern of [after, before]) {
    for (const match of content.matchAll(pattern)) {
      const value = match[1];
      if (!/\d/.test(value)) continue;
      // Do not turn a date or a hyphenated reference number into a code.
      const start = match.index! + match[0].indexOf(value);
      if (/^[-/－]\d/.test(content.slice(start + value.length))) continue;
      candidates.add(value);
    }
  }
  const signals: MessageSignals = { sensitive: candidates.size > 0 };
  if (candidates.size === 1) {
    const minutes = content.match(/(?:有效期|有效时间|有效|在)?\s*(\d{1,2})\s*分钟/);
    const ttl = minutes ? Math.max(1, Math.min(10, Number(minutes[1]))) : 5;
    signals.verificationCode = { value: [...candidates][0], validUntil: createdAt + ttl * 60000 };
  }
  const pickup = content.match(/(?:取件码|取货码|提货码)[\s:：为是【\[]*([A-Z0-9]+(?:[-－][A-Z0-9]+){0,3})/i);
  if (pickup && pickup[1].length >= 3 && pickup[1].length <= 24 && /\d/.test(pickup[1])) signals.pickupCode = pickup[1];
  return signals;
}
