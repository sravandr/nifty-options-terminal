"""Verify local imports, assets, route links and the running project's served code."""
import argparse
import hashlib
import json
import re
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / 'dist'

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--url', help='Optional running Terminal URL, e.g. http://127.0.0.1:4174')
    args = parser.parse_args()
    failures, verified = [], []
    app = (DIST / 'app.js').read_text(encoding='utf-8')
    nav_line = next(line for line in app.splitlines() if line.startswith('const nav='))
    routes = set(re.findall(r"\['(/[^']*)'", nav_line))
    for path in sorted(DIST.glob('*')):
        if path.suffix not in ('.js','.html','.css'): continue
        content = path.read_text(encoding='utf-8')
        references = []
        if path.suffix == '.js':
            references += re.findall(r"\bfrom\s+['\"]([^'\"]+)['\"]", content)
            references += re.findall(r"\bimport\s*\(\s*['\"]([^'\"]+)['\"]", content)
        references += re.findall(r'(?:src|href)=[\'"]([^\'"${}]+)[\'"]', content)
        if path.suffix == '.css': references += re.findall(r'url\([\'"]?([^\)\'"${}]+)', content)
        for reference in references:
            if reference.startswith('#/'):
                if reference[1:] not in routes: failures.append(f'{path.name}: missing route {reference}')
                else: verified.append(f'route {reference}')
            elif reference.startswith('#'):
                continue
            elif reference.startswith(('./','../')):
                target = (path.parent / urllib.parse.urlsplit(reference).path).resolve()
                if not target.is_relative_to(ROOT) or not target.is_file(): failures.append(f'{path.name}: missing local asset {reference}')
                else: verified.append(f'asset {reference}')
            elif reference.startswith('/api/'):
                continue  # API endpoints are covered by the data-layer tests.
            elif reference.startswith(('http:','https:','data:','mailto:')):
                continue
            else: failures.append(f'{path.name}: unexpected local reference {reference}')
        if re.search(r'f0fd|\.codex[/\\]worktrees|file://|127\.0\.0\.1:4175', content):
            failures.append(f'{path.name}: stale worktree or preview URL')
    hosting = json.loads((ROOT / '.openai/hosting.json').read_text(encoding='utf-8'))
    if (ROOT / hosting['static']['directory']).resolve() != DIST: failures.append('Hosting static directory differs from dist')
    served = []
    if args.url:
        for path in sorted(DIST.iterdir()):
            if not path.is_file(): continue
            route = '/' if path.name == 'index.html' else '/' + urllib.parse.quote(path.name)
            with urllib.request.urlopen(args.url.rstrip('/') + route, timeout=15) as response: payload = response.read()
            if hashlib.sha256(payload).digest() != hashlib.sha256(path.read_bytes()).digest(): failures.append(f'Served code differs: {path.name}')
            else: served.append(path.name)
    summary = {'projectRoot':str(ROOT),'localReferencesVerified':len(verified),'routes':sorted(routes),
               'servedFilesVerified':served,'failures':failures}
    print(json.dumps(summary,indent=2))
    if failures: raise SystemExit(1)

if __name__ == '__main__': main()
