import http.client
import json
import sys
import time


def request(route, model=None):
    conn = http.client.HTTPConnection(sys.argv[1], timeout=1.5)
    try:
        if model is None:
            conn.request('GET', '/api/' + route)
        else:
            conn.request('POST', '/api/' + route, json.dumps({'model': model}),
                         {'Content-Type': 'application/json'})
        response = conn.getresponse()
        if response.status != 200:
            raise ValueError('unexpected Ollama status')
        raw = response.read(2 * 1024 * 1024 + 1)
        if len(raw) > 2 * 1024 * 1024:
            raise ValueError('Ollama metadata exceeds limit')
        result = json.loads(raw)
        if not isinstance(result, dict):
            raise ValueError('unexpected Ollama metadata')
        return result
    finally:
        conn.close()


def models(route='tags'):
    rows = request(route)['models']
    if not isinstance(rows, list) or len(rows) > 128 or any(not isinstance(row, dict) for row in rows):
        raise ValueError('invalid model list')
    return rows


def local_model(row):
    return not row.get('remote_model') and not row.get('remote_host')


def capabilities(row):
    values = row.get('capabilities')
    return [flag for flag in ('completion', 'thinking', 'vision', 'tools')
            if isinstance(values, list) and flag in values]


def identity(row):
    return row.get('name'), row.get('digest'), row.get('size')


def metadata(rows, pins):
    inspected = []
    deadline = time.monotonic() + 3
    for row in rows:
        name, digest, _ = identity(row)
        if not local_model(row):
            row['capabilities'] = []
            continue
        details = row.get('details')
        context = details.get('context_length') if isinstance(details, dict) else None
        if (not isinstance(name, str) or pins.get(name) != digest or digest is None or
                ('completion' in capabilities(row) and type(context) is int and context > 0)):
            continue
        if time.monotonic() >= deadline:
            break
        try:
            show = request('show', name)
            info = show['model_info']
            context = info[info['general.architecture'] + '.context_length']
            if local_model(show) and type(context) is int and context > 0:
                inspected.append((row, capabilities(show), context))
        except (KeyError, TypeError, ValueError, OSError, http.client.HTTPException):
            continue
    if inspected:
        # /api/show 沒有保證回傳摘要，前後以 /api/tags 核對同一份本機模型。
        latest = models()
        for row, flags, context in inspected:
            matches = [current for current in latest if current.get('name') == row.get('name')]
            if len(matches) == 1 and local_model(matches[0]) and identity(row) == identity(matches[0]):
                details = row.get('details')
                row['details'] = dict(details if isinstance(details, dict) else {}, context_length=context)
                row['capabilities'] = flags


def model_list(pins):
    rows = models()
    metadata(rows, pins)
    # 只回傳工作區實際使用的欄位，兩份清單共用 SSH 的輸出上限。
    result = []
    for row in rows:
        item = {key: row[key] for key in ('name', 'digest', 'size') if key in row}
        details = row.get('details')
        if isinstance(details, dict):
            item['details'] = {k: details[k] for k in ('family', 'parameter_size', 'quantization_level', 'context_length') if k in details}
        item['capabilities'] = capabilities(row)
        result.append(item)
    return {'models': result}


def resident_list():
    return {'models': [{k: row[k] for k in ('name', 'digest') if k in row} for row in models('ps')]}


pins = json.loads(sys.argv[2])
if sys.argv[3:] == ['inventory']:
    result = {}
    for name, read in [('tags', lambda: model_list(pins)), ('ps', resident_list)]:
        try:
            result[name] = read()
        except (KeyError, TypeError, ValueError, OSError, http.client.HTTPException):
            result[name] = None
    print(json.dumps(result))
elif len(sys.argv) == 3:
    print(json.dumps(model_list(pins)))
else:
    rows = models()
    metadata(rows, pins)
    name, size, context = sys.argv[3:]
    matches = [row for row in rows if row.get('name') == name]
    if len(matches) == 1:
        row = matches[0]
        details = row.get('details')
        maximum = details.get('context_length') if isinstance(details, dict) else None
        if (local_model(row) and identity(row) == (name, pins[name], int(size)) and
                'completion' in capabilities(row) and type(maximum) is int and maximum >= int(context)):
            sys.exit(0)
    sys.exit(1)
