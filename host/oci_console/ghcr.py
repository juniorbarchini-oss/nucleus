"""The versions of an image in ghcr.io, a thousand at a time.

skopeo asks for them in small pages. An image with 35,000 needs hundreds of requests, and the registry
answers that they are too many: skopeo waits, asks again and takes minutes.

It runs as a program of its own, so that whoever starts it can end it on time whatever it is waiting for:
python3 -I ghcr.py <name> <seconds> <registry> <seconds of rest>"""
import http.client
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

REGISTRY = "https://ghcr.io"
PAGE, MOST = 1000, 500  # tags in a page, and pages
REST = 30  # seconds without asking, when the registry says that it was too much
ANSWER, WHOLE = 1 << 20, 14 << 20  # bytes of an answer, and of the list: the console takes 16 MiB
NAME = re.compile(r"[a-z0-9]+(?:[._-]+[a-z0-9]+)*(?:/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)+")
NEXT = re.compile(r'<([^<>]+)>\s*;\s*rel="?next"?')


class TooMany(Exception):
    """It was asked too many times, and there is no time left to wait."""


class NoAnswer(Exception):
    pass


class Unknown(Exception):
    """Not an image that anybody can see, or not the answer that was expected."""


class TooLong(Exception):
    """The console could not take the list."""


CODES = {TooMany: 3, NoAnswer: 4, Unknown: 5, TooLong: 6}


class Stay(urllib.request.HTTPRedirectHandler):
    """The token goes nowhere else."""

    def redirect_request(self, *_):
        return None


OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), Stay())


def _get(url, deadline, token=None):
    if (left := deadline - time.monotonic()) <= 0:
        raise NoAnswer
    request = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"} if token else {})
    try:
        with OPENER.open(request, timeout=min(left, 30)) as answer:
            raw = answer.read(ANSWER + 1)
            link = answer.headers.get("Link") or ""
        if len(raw) > ANSWER:
            raise TooLong
        found = json.loads(raw)
    except urllib.error.HTTPError as error:
        error.close()
        raise (TooMany if error.code == 429 else NoAnswer if error.code >= 500 else Unknown) from None
    except (OSError, http.client.HTTPException):
        raise NoAnswer from None
    except ValueError:
        raise Unknown from None
    if not isinstance(found, dict):
        raise Unknown
    return found, link


def _patient(url, deadline, rest, token=None):
    """The same, but it rests and goes on from the same page if the registry says that it was too much."""
    while True:
        try:
            return _get(url, deadline, token)
        except TooMany:
            if deadline - time.monotonic() <= rest:
                raise
            time.sleep(rest)


def tags(name, wait, registry=REGISTRY, rest=REST):
    """Every tag of an image, as anybody can see them."""
    if not NAME.fullmatch(name):
        raise Unknown
    deadline = time.monotonic() + wait
    query = urllib.parse.urlencode({"service": "ghcr.io", "scope": f"repository:{name}:pull"})
    token = _patient(f"{registry}/token?{query}", deadline, rest)[0].get("token")
    if not isinstance(token, str):
        raise Unknown
    place = f"{registry}/v2/{name}/tags/list?"
    url, found, size = f"{place}n={PAGE}", [], 0
    for _ in range(MOST):
        page, link = _patient(url, deadline, rest, token)
        some = page.get("tags", False)
        if some is None:
            some = []
        if not isinstance(some, list) or not all(isinstance(tag, str) for tag in some):
            raise Unknown
        found += some
        size += sum(len(json.dumps(tag)) + 2 for tag in some)
        if size > WHOLE:
            raise TooLong
        if not (following := NEXT.search(link)):
            return found
        url = urllib.parse.urljoin(url, following[1])
        if not url.startswith(place):
            raise Unknown
    raise TooLong


def command(name, wait):
    return [sys.executable, "-I", "-B", __file__, name, wait, REGISTRY, REST]


if __name__ == "__main__":
    try:
        print(json.dumps({"Tags": tags(sys.argv[1], float(sys.argv[2]), sys.argv[3], float(sys.argv[4]))}, indent=0))
    except tuple(CODES) as problem:
        sys.exit(CODES[type(problem)])
