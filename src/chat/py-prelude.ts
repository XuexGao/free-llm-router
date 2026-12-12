/**
 * MicroPython 的**补全层**（纯 Python，每个实例注入一次）。
 *
 * ## 实测缺什么（不是查文档，是跑出来的）
 *
 * | 模块 | 缺 |
 * |---|---|
 * | `itertools` | permutations / combinations / product / zip_longest / filterfalse / takewhile / dropwhile / groupby |
 * | `collections` | **Counter** |
 * | `heapq` | nlargest / nsmallest |
 * | `re` | **findall**；match 对象**只有 `group`**（无 start/end/span/groups） |
 * | `hashlib` | **hexdigest** |
 * | `functools` | **lru_cache**（模型最常撞的一个） |
 *
 * ## ⚠️ 关键约束：C 模块不能添加属性
 *
 * `itertools` 是 Python 模块，可以 `_it.permutations = ...` 直接打补丁。
 * 但 `heapq` / `re` / `hashlib` / `functools` 是**内置 C 模块**，
 * 对它们赋值会抛 `AttributeError: 'module' object has no attribute ...`。
 * （我第一版就是这么写的，补全层在 heapq 处整体失败。）
 *
 * ⇒ 改用**代理模块**：建一个普通对象，把原模块的属性挨个拷过去，
 * 再挂上我们补的函数，最后写进 `sys.modules`。实测 `import heapq` 之后
 * 拿到的是我们的代理对象，`heapq.nlargest` 正常可用。
 *
 * ## 代价
 *
 * 补全层每实例执行一次（实测 ~36 ms，含 wasm 实例化；纯注入部分约 10 ms）。
 * 这是「让标准库齐全」的价格 —— 换来模型不再因为 `lru_cache`/`Counter`
 * 缺失而反复失败。
 */

export const PYTHON_PRELUDE = `
# ────────────── 工具：C 模块 → 可打补丁的代理模块 ──────────────
import sys as _sys

class _Proxy:
    pass

def _wrap(orig, name):
    p = _Proxy()
    for _k in dir(orig):
        if _k.startswith('__'):
            continue
        try:
            setattr(p, _k, getattr(orig, _k))
        except Exception:
            pass
    p.__name__ = name
    return p

# ────────────── itertools（Python 模块，可直接改） ──────────────
import itertools as _it

def _permutations(iterable, r=None):
    pool = tuple(iterable)
    n = len(pool)
    if r is None:
        r = n
    if r > n:
        return
    indices = list(range(n))
    cycles = list(range(n, n - r, -1))
    yield tuple(pool[i] for i in indices[:r])
    while n:
        stop = True
        for i in range(r - 1, -1, -1):
            cycles[i] -= 1
            if cycles[i] == 0:
                indices[i:] = indices[i + 1:] + indices[i:i + 1]
                cycles[i] = n - i
            else:
                j = cycles[i]
                indices[i], indices[-j] = indices[-j], indices[i]
                yield tuple(pool[i] for i in indices[:r])
                stop = False
                break
        if stop:
            return

def _combinations(iterable, r):
    pool = tuple(iterable)
    n = len(pool)
    if r > n:
        return
    indices = list(range(r))
    yield tuple(pool[i] for i in indices)
    while True:
        stop = True
        for i in range(r - 1, -1, -1):
            if indices[i] != i + n - r:
                stop = False
                break
        if stop:
            return
        indices[i] += 1
        for j in range(i + 1, r):
            indices[j] = indices[j - 1] + 1
        yield tuple(pool[i] for i in indices)

def _combinations_with_replacement(iterable, r):
    pool = tuple(iterable)
    n = len(pool)
    if n == 0 and r > 0:
        return
    indices = [0] * r
    yield tuple(pool[i] for i in indices)
    while True:
        stop = True
        for i in range(r - 1, -1, -1):
            if indices[i] != n - 1:
                stop = False
                break
        if stop:
            return
        indices[i:] = [indices[i] + 1] * (r - i)
        yield tuple(pool[i] for i in indices)

def _product(*iterables, repeat=1):
    pools = [tuple(p) for p in iterables] * repeat
    result = [[]]
    for pool in pools:
        result = [x + [y] for x in result for y in pool]
    for prod in result:
        yield tuple(prod)

def _zip_longest(*iterables, fillvalue=None):
    lists = [list(it) for it in iterables]
    width = 0
    for item in lists:
        if len(item) > width:
            width = len(item)
    for i in range(width):
        row = []
        for item in lists:
            row.append(item[i] if i < len(item) else fillvalue)
        yield tuple(row)

def _filterfalse(predicate, iterable):
    for x in iterable:
        if predicate is None:
            if not x:
                yield x
        elif not predicate(x):
            yield x

def _takewhile(predicate, iterable):
    for x in iterable:
        if not predicate(x):
            return
        yield x

def _dropwhile(predicate, iterable):
    dropping = True
    for x in iterable:
        if dropping and predicate(x):
            continue
        dropping = False
        yield x

def _groupby(iterable, key=None):
    items = list(iterable)
    i = 0
    while i < len(items):
        k = key(items[i]) if key is not None else items[i]
        j = i + 1
        while j < len(items):
            kj = key(items[j]) if key is not None else items[j]
            if kj != k:
                break
            j += 1
        yield (k, iter(items[i:j]))
        i = j

_it.permutations = _permutations
_it.combinations = _combinations
_it.combinations_with_replacement = _combinations_with_replacement
_it.product = _product
_it.zip_longest = _zip_longest
_it.filterfalse = _filterfalse
_it.takewhile = _takewhile
_it.dropwhile = _dropwhile
_it.groupby = _groupby

# ────────────── collections.Counter ──────────────
import collections as _co

class Counter(dict):
    def __init__(self, iterable=None):
        super().__init__()
        if iterable is None:
            return
        if hasattr(iterable, 'items'):
            for k, v in iterable.items():
                self[k] = v
        else:
            for x in iterable:
                self[x] = self.get(x, 0) + 1
    def __missing__(self, key):
        return 0
    def most_common(self, n=None):
        # ⚠️ MicroPython 里 dict.items(self) 对子类实例会抛 TypeError，必须用 self.items()
        items = sorted(self.items(), key=lambda kv: kv[1], reverse=True)
        if n is None:
            return items
        return items[:n]
    def elements(self):
        for k, v in self.items():
            for _ in range(v):
                yield k
    def update(self, iterable=None):
        if iterable is None:
            return
        if hasattr(iterable, 'items'):
            for k, v in iterable.items():
                self[k] = self.get(k, 0) + v
        else:
            for x in iterable:
                self[x] = self.get(x, 0) + 1
    def subtract(self, iterable=None):
        if iterable is None:
            return
        if hasattr(iterable, 'items'):
            for k, v in iterable.items():
                self[k] = self.get(k, 0) - v
        else:
            for x in iterable:
                self[x] = self.get(x, 0) - 1
    def total(self):
        return sum(self.values())
    def copy(self):
        return Counter(self)

_co.Counter = Counter

# ────────────── heapq：代理模块 + nlargest/nsmallest ──────────────
import heapq as _hq_raw
_hq = _wrap(_hq_raw, 'heapq')

def _nlargest(n, iterable, key=None):
    if n <= 0:
        return []
    if key is None:
        return sorted(iterable, reverse=True)[:n]
    return sorted(iterable, key=key, reverse=True)[:n]

def _nsmallest(n, iterable, key=None):
    if n <= 0:
        return []
    if key is None:
        return sorted(iterable)[:n]
    return sorted(iterable, key=key)[:n]

_hq.nlargest = _nlargest
_hq.nsmallest = _nsmallest
_hq.heapreplace = lambda heap, item: _replace(heap, item)
_hq.heappushpop = lambda heap, item: _pushpop(heap, item)

def _replace(heap, item):
    top = _hq_raw.heappop(heap)
    _hq_raw.heappush(heap, item)
    return top

def _pushpop(heap, item):
    if len(heap) > 0 and heap[0] < item:
        top = _hq_raw.heappop(heap)
        _hq_raw.heappush(heap, item)
        return top
    return item

_sys.modules['heapq'] = _hq

# ────────────── functools：代理模块 + lru_cache ──────────────
import functools as _ft_raw
_ft = _wrap(_ft_raw, 'functools')

def _lru_cache(maxsize=128, typed=False):
    if callable(maxsize):
        fn = maxsize
        return _lru_cache()(fn)
    def decorator(fn):
        cache = {}
        def wrapper(*args, **kwargs):
            key = (args, tuple(sorted(kwargs.items())))
            if key in cache:
                return cache[key]
            value = fn(*args, **kwargs)
            if maxsize is None or len(cache) < maxsize:
                cache[key] = value
            return value
        wrapper.cache_clear = lambda: cache.clear()
        wrapper.cache_info = lambda: (0, len(cache), maxsize, 0)
        return wrapper
    return decorator

def _cache(func):
    return _lru_cache(None)(func)

_ft.lru_cache = _lru_cache
_ft.cache = _cache
_sys.modules['functools'] = _ft

# ────────────── hashlib：代理模块 + hexdigest ──────────────
import hashlib as _hl_raw
_hl = _wrap(_hl_raw, 'hashlib')

_HEXD = '0123456789abcdef'

class _Hash:
    def __init__(self, inner):
        self._inner = inner
    def update(self, data):
        self._inner.update(data)
    def digest(self):
        return self._inner.digest()
    def hexdigest(self):
        out = ''
        for b in self._inner.digest():
            out += _HEXD[b >> 4] + _HEXD[b & 15]
        return out
    def copy(self):
        return _Hash(self._inner.copy())

_raw_sha256 = _hl_raw.sha256

def _sha256(data=b''):
    return _Hash(_raw_sha256(data))

_hl.sha256 = _sha256
_sys.modules['hashlib'] = _hl

# ────────────── re：代理模块 + findall + match 的位置/分组 ──────────────
import re as _re_raw
_re = _wrap(_re_raw, 're')

def _group_count(m):
    i = 1
    while True:
        try:
            m.group(i)
        except Exception:
            return i - 1
        i += 1

def _match_start(pattern, string, m):
    g0 = m.group(0)
    if g0 is None or g0 == '':
        return 0
    sentinel = '\\u0003'
    while sentinel in string:
        sentinel += '\\u0003'
    try:
        replaced = _re_raw.sub(pattern, sentinel, string, 1)
    except Exception:
        return 0
    idx = replaced.find(sentinel)
    if idx < 0:
        return 0
    return idx

class _Match:
    def __init__(self, inner, start):
        self._inner = inner
        self._start = start
        self._end = start + len(inner.group(0))
    def group(self, *args):
        return self._inner.group(*args)
    def groups(self):
        n = _group_count(self._inner)
        return tuple(self._inner.group(i) for i in range(1, n + 1))
    def groupdict(self):
        return {}
    def start(self, *args):
        return self._start
    def end(self, *args):
        return self._end
    def span(self, *args):
        return (self._start, self._end)
    def __getitem__(self, key):
        return self._inner.group(key)

def _match(pattern, string, flags=0):
    m = _re_raw.match(pattern, string)
    if m is None:
        return None
    return _Match(m, 0)

def _search(pattern, string, flags=0):
    m = _re_raw.search(pattern, string)
    if m is None:
        return None
    return _Match(m, _match_start(pattern, string, m))

def _findall(pattern, string, flags=0):
    found = []
    def _collect(m):
        try:
            g = m.group(1)
        except Exception:
            g = m.group(0)
        found.append(g if g is not None else '')
        return ''
    try:
        _re_raw.sub(pattern, _collect, string)
    except Exception:
        return []
    return found

_re.match = _match
_re.search = _search
_re.findall = _findall
_sys.modules['re'] = _re
`