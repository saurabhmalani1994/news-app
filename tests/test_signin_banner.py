"""P1-1: every page shell carries the hidden sign-in banner that js/access-lapse.js shows
when the Cloudflare Access session lapses: role="alert", the exact words, a button that
reloads the page, and nothing dynamic in it."""
import re
from pathlib import Path

import pytest

from app import build

ROOT = Path(__file__).resolve().parent.parent
GOLDEN = ROOT / "tests" / "fixtures" / "golden_pool.json"
BANNER = re.compile(
    r'<p class="signin-banner" id="signin-banner" role="alert" hidden>Your sign-in has expired\. '
    r'<button class="signin-banner-link" id="signin-banner-link" type="button">Sign in again</button></p>'
)


@pytest.fixture(scope="module")
def dist(tmp_path_factory):
    out = tmp_path_factory.mktemp("signin")
    assert build.main(["--pool", str(GOLDEN), "--out", str(out)]) == 0
    return out


@pytest.mark.parametrize("page", ["index.html", "health.html", "profile.html"])
def test_page_carries_the_hidden_banner_once(dist, page):
    html = (dist / page).read_text(encoding="utf-8")
    assert len(BANNER.findall(html)) == 1, page


def test_banner_text_reads_exactly_as_the_brief_says(dist):
    html = (dist / "index.html").read_text(encoding="utf-8")
    m = re.search(r'<p class="signin-banner"[^>]*>(.*?)</p>', html)
    assert re.sub(r"<[^>]+>", "", m.group(1)) == "Your sign-in has expired. Sign in again"


def test_banner_script_ships_and_is_precached(dist):
    assert (dist / "js" / "access-lapse.js").is_file()
    assert "/js/access-lapse.js" in (dist / "sw.js").read_text(encoding="utf-8")


def test_a_404_page_ships_so_a_missing_json_file_is_not_the_index_page(dist):
    """P1 review S2: without a top-level 404.html Pages serves index.html as a 200 for a
    missing jev.json or reserve file. The 404 page is static, small and not precached."""
    page = (dist / "404.html").read_text(encoding="utf-8")
    assert "<title>Not found</title>" in page
    assert "<script" not in page
    assert "/404" not in (dist / "sw.js").read_text(encoding="utf-8")


def test_banner_css_sits_above_the_bottom_nav_in_tokens():
    """P1 review N5: not over the masthead. NS2: z-index 2 and after the reader in the page, so
    it shows over the reader and versions view; the sheet (3) and toast (4) stay above."""
    css = (ROOT / "app" / "static" / "style.css").read_text(encoding="utf-8")
    block = re.search(r"\.signin-banner \{(.*?)\}", css, re.S).group(1)
    assert "bottom: calc(var(--chrome-bottom-nav)" in block
    assert "z-index: 2;" in block
    assert "var(--color-nav-surface)" in block and "#" not in block
