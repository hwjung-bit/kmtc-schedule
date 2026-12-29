"""Live berth times for KMTC vessels, read straight from Korean terminal sites.

Usage: python berth.py [--open] [vessel codes...]
Only reads the schedule app's DB, for comparison. With --publish (used by the
app's GitHub Action) it stores the result in config key 'berth_kr' and never
touches the schedule tables.
"""
import concurrent.futures as cf
import html
import http.cookiejar
import json
import os
import re
import ssl
import sys
import time
import urllib.error
import urllib.parse as up
import urllib.request as ur
from datetime import datetime, timedelta, timezone
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent / 'index.html'
APP = REPO if REPO.exists() else Path(
    r'D:/CLAUDE CODE/(제작중) VESSEL AUTO ROUTE CHECK'
           r'/APPLICATION/supabase-app/index.html')
DB = 'https://zfwdipsgdfrqkjjjajgz.supabase.co/rest/v1/'
OUT = Path(r'D:/DATA/Desktop/국내_실시간_접안.html')
KST = timezone(timedelta(hours=9))
NOW = D1 = D2 = None
XHR = {'X-Requested-With': 'XMLHttpRequest'}
KR_PORTS = {
    '부산': 'PUS PNC HBGT HBCT DGT BPT BPTS BNCT HJNC HPNT'.split(),
    '인천': ['INC'], '광양': ['KAN'], '울산': ['USN', 'UNCT'],
    '포항': ['KPO']}


def set_now():
    global NOW, D1, D2
    NOW = datetime.now(KST).replace(tzinfo=None)
    D1, D2 = NOW - timedelta(days=1), NOW + timedelta(days=20)


set_now()


class Web:
    """Cookie-keeping client; falls back when a terminal's cert is broken."""

    def __init__(self):
        jar = ur.HTTPCookieProcessor(http.cookiejar.CookieJar())
        self.strict = ur.build_opener(jar)
        self.loose = ur.build_opener(jar, ur.HTTPSHandler(
            context=ssl._create_unverified_context()))

    def get(self, url, data=None, headers=None):
        h = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'}
        req = ur.Request(url, data=data, headers={**h, **(headers or {})})
        try:
            raw = self.strict.open(req, timeout=20).read()
        except urllib.error.URLError as e:
            if not isinstance(e.reason, ssl.SSLError):
                raise
            raw = self.loose.open(req, timeout=20).read()
        try:
            return raw.decode()
        except UnicodeDecodeError:
            return raw.decode('cp949', 'replace')


def table(text):
    text = re.sub(r'<!--.*?-->', '', text, flags=re.S)
    out = []
    for r in re.findall(r'<tr\b.*?</tr>', text, re.S | re.I):
        cells = re.findall(r'<t[dh]\b[^>]*>(.*?)</t[dh]>', r, re.S | re.I)
        out.append([' '.join(html.unescape(
            re.sub(r'<[^>]+>', ' ', c)).split()) for c in cells])
    return out


def when(s):
    m = re.search(r'(\d{4})\D(\d\d)\D(\d\d)\s+\(?(\d\d):(\d\d)', s or '')
    return datetime(*map(int, m.groups())) if m else None


def call(name, berth, etb, etd, voy='', b_act=None, d_act=None):
    """b_act / d_act: True actual, False planned, None = site doesn't say."""
    return dict(name=name, berth=berth, etb=when(etb), etd=when(etd),
                voy=voy.strip(), b_act=b_act, d_act=d_act)


def by_header(rows, names):
    """Read a table by its header text so column moves fail loudly."""
    for i, r in enumerate(rows):
        idx = {}
        for k, pat in names.items():
            hit = [n for n, c in enumerate(r)
                   if re.search(pat, c.replace(' ', ''))]
            if hit:
                idx[k] = hit[0]
        if len(idx) == len(names):
            return [{k: x[n] for k, n in idx.items()}
                    for x in rows[i + 1:] if len(x) > max(idx.values())]
    raise ValueError('표 머리글을 찾지 못함')


def paren(s):
    return None if not s else not s.startswith('(')


def hbct():
    # The page shows only 20 ships from a given day on. Start two days back
    # to keep ships already alongside, then continue from the last day shown.
    out, d = {}, NOW - timedelta(days=2)
    for _ in range(14):
        q = up.urlencode(dict(
            langType='K', mainType='T01', subType='01', optType='T',
            terminal='HBCTLIB', year=d.year, month=f'{d:%m}', day=f'{d:%d}'))
        rows = by_header(table(Web().get(
            'https://custom.hktl.com/jsp/T01/sunsuk.jsp?' + q)), dict(
                k='^터미널$', n='^선명$', b='^선석$', v='선사항차',
                i='접안예정', o='출항예정'))
        for r in rows:
            out[r['k']] = call(r['n'], r['b'], r['i'], r['o'], r['v'])
        last = max((t for t in (when(r['i']) for r in rows) if t),
                   default=None)
        if len(rows) < 20 or not last or last > D2:
            break
        d = max(last, d + timedelta(days=1))
    return list(out.values())


def juct():
    rs = by_header(table(Web().get(
        'https://www.juct.co.kr/web/NEW/schedule/index.asp')), dict(
        n='^모선명$', i='입항예정', o='출항예정'))
    return [call(r['n'], '', r['i'], r['o']) for r in rs]


def bpt():
    base = 'https://info.bptc.co.kr'
    ref = (base + '/content/sw/frame/berth_status_text_frame_sw_kr.jsp'
           '?p_id=BETX_SH_KR&snb_num=2&snb_div=service')
    w = Web()
    w.get(ref)
    body = up.urlencode(dict(
        v_time='month', ROCD='ALL', ORDER='item1', v_gu='A')).encode()
    rs = by_header(table(w.get(
        base + '/Berth_status_text_servlet_sw_kr', body, {'Referer': ref})),
        dict(g='^구분$', b='^선석$', n='선박명', p='입항예정', i='^입항일시',
             o='출항일시'))
    # An empty arrival cell means the ship is still only planned
    return [call(r['n'], f"{r['g']} {r['b']}", r['i'] or r['p'], r['o'],
                 b_act=bool(when(r['i'])) and when(r['i']) <= NOW)
            for r in rs]


def dgt():
    base = 'https://info.dgtbusan.com/DGT/esvc/vessel/'
    w = Web()
    page = w.get(base + 'berthScheduleT')
    h = {**XHR, 'Content-Type': 'application/json'}
    t = re.search(r'name="_csrf"[^>]*content="([^"]+)"', page)
    n = re.search(r'name="_csrf_header"[^>]*content="([^"]+)"', page)
    if t:
        h[n.group(1) if n else 'X-CSRF-TOKEN'] = t.group(1)
    q = dict(fromDate=f'{D1:%Y%m%d}', toDate=f'{D2:%Y%m%d}',
             vessel='', voyage='', route='')
    d = json.loads(w.get(base + 'vesselSchedule', json.dumps(q).encode(), h))
    return [call(r['vesselName'], r['berthNo'], r['atb'] or r['etb'],
                 r['atd'] or r['etd'],
                 f"{r['inVoyage'] or ''}/{r['outVoyage'] or ''}",
                 bool(r['atb']), bool(r['atd'])) for r in d['vesselSchedules']]


def hjnc():
    u = 'https://www.hjnc.co.kr/esvc/vessel/berthScheduleT'
    w = Web()
    w.get(u)
    q = up.urlencode(dict(startDate=f'{D1:%Y-%m-%d}', endDate=f'{D2:%Y-%m-%d}',
                          sort='ETB', dateType='', route='', oper='',
                          amount=200, page=1))
    d = json.loads(json.loads(w.get(f'{u}/data?{q}', None, XHR))
                   ['stringContent'])
    return [call(r['VSL_NM'], r['BERTH_NO'], r['ATA'] or r['ETB'], r['ATD'],
                 r['OPR_VOY'] or '', r['STATUS'] in ('done', 'work'),
                 r['STATUS'] == 'done') for r in d]


def pnc():
    rs = by_header(table(Web().get(
        'https://svc.pncport.com/info/CMS/Ship/Info.pnc?mCode=MN014')),
        dict(n='모선명', b='^선석$', v='선사항차', i='접안\\(예정', o='출항\\(예정'))
    return [call(r['n'], r['b'], r['i'], r['o'], r['v']) for r in rs]


def form_fields(text, name):
    """Current values of a page's search form, as a browser would send them."""
    f = re.search(rf'<form[^>]*name="{name}".*?</form>', text, re.S | re.I)
    out = {}
    for tag in re.findall(r'<input[^>]*>', f.group(0)):
        n = re.search(r'name="([^"]+)"', tag)
        v = re.search(r'value="([^"]*)"', tag)
        if n and ('type="radio"' not in tag or 'checked' in tag):
            out[n.group(1)] = v.group(1) if v else ''
    return out


def status_table(url):
    w = Web()
    page = w.get(url)
    q = form_fields(page, 'submitForm')
    q.update(strdStDate=f'{D1:%Y-%m-%d}', strdEdDate=f'{D2:%Y-%m-%d}')
    token = re.search(r"name:\s*'CSRF_TOKEN',\s*value:\s*'([^']+)'", page)
    if token:
        q['CSRF_TOKEN'] = token.group(1)
    rs = by_header(table(w.get(url, up.urlencode(q).encode(),
                               {'Referer': url})), dict(
        n='^선명$', b='^선석$', v='선사항차', i='접안\\(예정', o='출항\\(예정',
        s='^상태$'))
    return [call(r['n'], r['b'], r['i'], r['o'], r['v'],
                 r['s'] in ('ARRIVED', 'DEPARTED'), r['s'] == 'DEPARTED')
            for r in rs]


def icpa(term):
    rs = []
    for n in range(1, 7):  # 20 ships a page
        got = by_header(table(Web().get(
            'https://scon.icpa.or.kr/vescall/list.do?menuKey=19'
            f'&searchTermCd={term}&currentPageNo={n}')), dict(
                n='선박명', b='^선석$', v='입항차', i='접안\\(예정',
                o='출항\\(예정'))
        rs += got
        if len(got) < 20:
            break
    # The name cell also carries the bollard, e.g. "KMTC DALIAN 22(372m)"
    return [call(re.sub(r'\s+-?\d+\s*(\(.*)?$', '', r['n']), r['b'], r['i'],
                 r['o'], r['v'], paren(r['i']), paren(r['o'])) for r in rs]


def snct():
    rs = by_header(table(Web().get(
        'https://snct.sun-kwang.co.kr/infoservice/webpage/vessel/'
        'vslScheduleText.jsp')), dict(
        n='선박명', b='^선석$', v='입항차', i='접안\\(예정', o='출항\\(예정'))
    # The name cell also carries the bollard, e.g. "KMTC DALIAN 22(372m)"
    return [call(re.sub(r'\s+-?\d+\s*(\(.*)?$', '', r['n']), r['b'], r['i'],
                 r['o'], r['v'], paren(r['i']), paren(r['o'])) for r in rs]


def gwct():
    rs = by_header(table(Web().get(
        'http://www.gwct.co.kr/sub/sub_B2?v_time=month&page=1&pageSize=500')),
        dict(
        n='선박명', b='^선석$', v='선사항차', i='입항일시', o='출항일시'))
    return [call(r['n'], r['b'], r['i'], r['o'], r['v']) for r in rs]


def kit():
    # Graphic chart: details sit in per-vessel tooltip tables
    # One week per view
    out, cur = {}, {}
    rows = [r for n in range(0, 20, 6) for r in table(Web().get(
        f'https://info.kitl.com/jsp/T03/bonsun.jsp?cdate={NOW + timedelta(days=n):%Y%m%d}'))]
    for r in rows:
        if len(r) != 2:
            continue
        k = r[0].replace(' ', '')
        if k == '모선명':
            cur = {'n': r[1]}
        elif k.startswith('선석/'):
            cur['b'] = r[1].split('/')[0]
        elif k == '접안시간':
            cur['i'] = r[1]
        elif k == '출항시간' and 'i' in cur:
            out[cur['n'], cur['i']] = call(
                cur['n'], cur.get('b', ''), cur['i'], r[1])
    if not out:
        raise ValueError('선박 정보를 찾지 못함')
    return list(out.values())


def unct():
    d = json.loads(Web().get(
        'http://www.unct.co.kr/json/comm/commonSelect.do'
        '?sqlId=es010_100Qry.selectBerthScheduleList'
        f'&from={D1:%Y%m%d}&to={D2:%Y%m%d}'))['queryResult']
    out = []
    for r in d:
        c = call(r['cdvVslName'], r['vsbVoyBerthno'], r['etb'], r['etd'],
                 f"{r.get('vsbVoyEvoyagein', '')}/"
                 f"{r.get('vsbVoyEvoyageout', '')}",
                 r['vsbVoyStatus'] != 'P', r['vsbVoyStatus'] == 'D')
        c['skip'] = 'SKIP' in (r.get('vsbVoyRemarks') or '').upper()
        out.append(c)
    return out


def kpol():
    rs = by_header(table(Web().get(
        'https://www.pohangport.com/info/ShipBerthT.pict?MENU_SEQ=341'
        '&PAGE_SEQ=301&LANG=ko_KR')), dict(
        n='모선명', b='^선석$', v='선사항차', i='접안\\(예정', o='출항\\(예정'))
    return [call(r['n'], r['b'], r['i'], r['o'], r['v']) for r in rs]


SITES = [
    ('부산', '신감만 HBCT', hbct), ('부산', '신선대·감만 BPT', bpt),
    ('부산', '신항 DGT', dgt), ('부산', '신항 HJNC', hjnc),
    ('부산', '신항 PNC', pnc),
    ('부산', '신항 HPNT', lambda: status_table(
        'https://www.hpnt.co.kr/infoservice/vessel/vslScheduleList.jsp')),
    ('부산', '신항 PNIT', lambda: status_table(
        'https://www.pnitl.com/infoservice/vessel/vslScheduleList.jsp')),
    ('인천', 'ICT', lambda: icpa('IT003')),
    ('인천', '한진인천 HJIT', lambda: icpa('IT004')),
    ('인천', '선광 SNCT', snct), ('광양', 'KIT', kit),
    ('광양', 'GWCT', gwct), ('울산', 'UNCT', unct), ('울산', '정일 JUCT', juct),
    ('포항', '영일신항 KPOL', kpol)]
# BNCT is left out on purpose: its robots.txt disallows automated access
MISSING = '부산 BCT·BNCT'


def norm(s):
    return re.sub(r'[^A-Z0-9]', '', s.upper())


def db(path, **q):
    src = re.sub(r"'\s*\+\s*'", '', APP.read_text(encoding='utf-8'))
    key = re.search(r'eyJ[\w-]+\.[\w-]+\.[\w-]+|sb_publishable_[\w-]+',
                    src).group(0)
    return json.loads(Web().get(DB + path + '?' + up.urlencode(q), None,
                                {'apikey': key,
                                 'Authorization': 'Bearer ' + key}))


def app_calls():
    ports = ','.join(p for v in KR_PORTS.values() for p in v)
    rows = db('schedules', select='vessel_code,port_code,voyage_no,etb,etd',
              port_code=f'in.({ports})', limit=1000,
              etb=f'gte.{D1 - timedelta(days=5):%Y-%m-%d}',
              **{'and': f'(etb.lte.{D2 + timedelta(days=5):%Y-%m-%d})'})
    for r in rows:
        for k in ('etb', 'etd'):
            if r[k]:
                t = datetime.fromisoformat(r[k].replace('Z', '+00:00'))
                r[k] = t.astimezone(KST).replace(tzinfo=None)
    return rows


def collect():
    ships = {norm(s['name']): s['code'] for s in db('ships',
                                                    select='code,name')}
    with cf.ThreadPoolExecutor(8) as ex:
        plan = ex.submit(app_calls)
        jobs = [(p, t, ex.submit(f)) for p, t, f in SITES]
    plan, calls, status, seen = plan.result(), [], [], set()
    for port, term, job in jobs:
        try:
            rows = job.result()
            status.append((term, len(rows), ''))
        except Exception as e:
            status.append((term, 0, f'{type(e).__name__}: {e}'[:90]))
            continue
        for c in rows:
            code = ships.get(norm(c['name']))
            key = (code, term, c['etb'])
            if not code or not c['etb'] or key in seen:
                continue
            seen.add(key)
            if (c['etd'] or c['etb']) < D1:
                continue
            c.update(code=code, port=port, term=term)
            calls.append(c)
    # Pair each terminal call with one app call, closest first, so two
    # calls at the same port never share a single app entry.
    pairs = sorted(
        ((abs(r['etb'] - c['etb']), i, j) for i, c in enumerate(calls)
         for j, r in enumerate(plan)
         if r['vessel_code'] == c['code'] and r['etb']
         and r['port_code'] in KR_PORTS[c['port']]
         and abs(r['etb'] - c['etb']) <= timedelta(days=4)))
    used = set()
    for c in calls:
        c['app'] = None
    for _, i, j in pairs:
        if calls[i]['app'] is None and j not in used:
            calls[i]['app'] = plan[j]
            used.add(j)
    # App calls due within 3 days that no terminal lists
    lone = [r for j, r in enumerate(plan) if j not in used and r['etb']
            and NOW <= r['etb'] <= NOW + timedelta(days=3)]
    return (sorted(calls, key=lambda c: c['etb']), status,
            sorted(lone, key=lambda r: r['etb']))


def lone_text(lone):
    name = {p: k for k, v in KR_PORTS.items() for p in v}
    return ', '.join(f"{r['vessel_code']} {name[r['port_code']]} "
                     f"{fmt(r['etb'])}" for r in lone) or '없음'


def state(c):
    if c.get('skip'):
        return '기항 취소(SKIP)'
    if c['etd'] and c['etd'] <= NOW and c['d_act'] is not False:
        return '출항'
    if c['etb'] <= NOW and c['b_act'] is not False:
        return '접안 중'
    return '예정'


def fmt(t):
    return f"{t:%m/%d}({'월화수목금토일'[t.weekday()]}) {t:%H:%M}" if t else '-'


def gap(c):
    if not c['app']:
        return '앱에 없음'
    h = (c['etb'] - c['app']['etb']).total_seconds() / 3600
    size = f'{abs(h) * 60:.0f}분 ' if abs(h) < 1 else f'{abs(h):.0f}시간 '
    return '같음' if abs(h) < 0.1 else size + (
        '늦음' if h > 0 else '빠름')


def page(calls, status, lone):
    e = html.escape
    body = ''
    for c in calls:
        s, g = state(c), gap(c)
        big = c['app'] and abs(c['etb'] - c['app']['etb']) >= timedelta(hours=3)
        cls = {'접안 중': 'on', '출항': 'off'}.get(s, '')
        vals = [f"<b>{c['code']}</b>", c['port'], e(c['term']), e(c['berth']),
                f"<b>{fmt(c['etb'])}</b>", fmt(c['etd']), s,
                fmt(c['app'] and c['app']['etb']),
                f"<span class={'warn' if big else 'ok'}>{g}</span>"]
        body += f'<tr class="{cls}">' + ''.join(
            f'<td>{v}</td>' for v in vals) + '</tr>'
    bad = [f'{t} ({e(m)})' for t, _, m in status if m]
    note = '조회 실패: ' + ', '.join(bad) if bad else '조회 실패 없음'
    head = ''.join(f'<th>{h}</th>' for h in (
        '선박 항구 터미널 선석 접안 출항 상태 앱_접안 앱_대비'
    ).replace('_', '&nbsp;').split(' '))
    return f'''<!DOCTYPE html><html lang="ko"><meta charset="utf-8">
<title>국내 실시간 접안</title><style>
body{{font:14px "Malgun Gothic",sans-serif;margin:24px;color:#222}}
h1{{font-size:20px;margin:0 0 4px}}p{{margin:4px 0 12px;color:#555}}
table{{border-collapse:collapse}}
th,td{{border:1px solid #ccc;padding:6px 12px;white-space:nowrap}}
th{{background:#f0f2f5}}.on td{{background:#e8f5e9}}.off td{{color:#999}}
.warn{{color:#c62828;font-weight:700}}.ok{{color:#555}}</style>
<h1>국내 실시간 접안</h1>
<p>조회 {NOW:%Y-%m-%d %H:%M} (한국시각), 터미널 {len(status)}곳 직접 조회</p>
<table><tr>{head}</tr>{body}</table>
<p>앱에는 있으나 터미널 목록에 없음(3일 이내): {lone_text(lone)}<br>{note}<br>미지원 터미널: {MISSING}</p></html>'''


def iso(t):
    return t.strftime('%Y-%m-%dT%H:%M:00+09:00') if t else None


def payload(calls, status, old):
    """App feed. A terminal that failed keeps its last good rows and time."""
    at = iso(NOW)
    was = {t['name']: t for t in old.get('terminals', [])}
    terms = [dict(name=t, at=was.get(t, {}).get('at') if err else at,
                  ok=not err) for t, _, err in status]
    rows = [dict(code=c['code'], port=c['port'], term=c['term'],
                 berth=c['berth'], etb=iso(c['etb']), etd=iso(c['etd']),
                 state=state(c))
            for c in calls]
    failed = {t for t, _, err in status if err}
    rows += [r for r in old.get('rows', []) if r['term'] in failed]
    return dict(at=at, terminals=terms, rows=rows)


def publish():
    set_now()
    calls, status, _ = collect()
    if all(err for _, _, err in status):
        raise RuntimeError('every terminal failed')
    old = db('config', select='value', key='eq.berth_kr')
    data = payload(calls, status, json.loads(old[0]['value'])
                   if old else {})
    key = os.environ['SUPABASE_KEY']
    Web().get(DB + 'config?on_conflict=key', json.dumps(
        [dict(key='berth_kr', value=json.dumps(data, ensure_ascii=False))]
    ).encode(), {'apikey': key, 'Authorization': 'Bearer ' + key,
                 'Content-Type': 'application/json',
                 'Prefer': 'resolution=merge-duplicates'})
    print(data['at'], len(data['rows']), 'calls; failed:',
          [f'{t}: {e}' for t, _, e in status if e])


def publish_loop(minutes):
    end = time.time() + minutes * 60
    while time.time() < end:
        began = time.time()
        try:
            publish()
        except Exception as e:
            print('publish failed:', repr(e)[:200])
        sys.stdout.flush()
        time.sleep(max(30, 600 - (time.time() - began)))


def main():
    sys.stdout.reconfigure(encoding='utf-8')
    if '--publish' in sys.argv:
        return publish_loop(float(os.environ.get('LOOP_MINUTES', 330)))
    want = {a.upper() for a in sys.argv[1:] if not a.startswith('--')}
    calls, status, lone = collect()
    OUT.write_text(page(calls, status, lone), encoding='utf-8')
    print(f'조회 {NOW:%Y-%m-%d %H:%M} KST')
    for c in calls:
        if not want or c['code'] in want:
            print(f"{c['code']} | {c['port']} {c['term']} {c['berth']} | "
                  f"접안 {fmt(c['etb'])} | 출항 {fmt(c['etd'])} | {state(c)} | "
                  f"앱 {fmt(c['app'] and c['app']['etb'])} | {gap(c)}")
    print('앱에만 있음(3일 이내):', lone_text(lone))
    print('터미널별 읽은 선박 수:', ', '.join(
        f'{t} {n}' + (f' 실패({m})' if m else '') for t, n, m in status))
    print('미지원:', MISSING)
    if '--open' in sys.argv:
        import subprocess
        subprocess.Popen(['cmd', '/c', 'start', '', 'chrome',
                          '--profile-directory=Profile 6', OUT.as_uri()])


if __name__ == '__main__':
    main()
