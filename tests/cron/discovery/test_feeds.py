"""A publisher is allowed to provide evidence, not to choose what Hermes can fetch."""

from datetime import UTC, datetime

import pytest

from cron.discovery.feeds import approved_sources, parse_feed


URL = "https://museum.example/announcements"
NOW = datetime(2026, 8, 15, 12, tzinfo=UTC)


def test_approved_feeds_are_bounded_and_do_not_accept_private_tokens_or_ambiguous_origins():
    assert approved_sources([URL, URL]) == (URL,)
    for value in ("http://museum.example/news", "https://user@museum.example/feed", "https://localhost/a",
                  "https://127.0.0.1/feed", "https://museum.example/path?secret=private", "https://x\\@y.example/"):
        assert approved_sources([value]) == ()
    assert approved_sources([URL, 6]) == ()
    assert approved_sources([f"https://p{i}.example/news" for i in range(10)]) == ()


def test_rss_evidence_is_plain_bounded_fresh_and_same_origin():
    def item(link, date="Fri, 14 Aug 2026 10:00:00 GMT"):
        return (f"<item><title>Call for exhibits</title><link>{link}</link><pubDate>{date}</pubDate>"
                "<description><![CDATA[<b>Local</b> artists &amp; students welcome.]]></description></item>")

    xml = "<rss><channel>" + "".join([
        item("/show"), item("/show#changes"), item("https://other.example/"), item("//attacker.example/post"),
        item("/opening", "14 Aug 2026 11:00:00 GMT"), item("/no-zone", "14 Aug 2026 11:00:00"),
        item("/old", "Fri, 01 Jan 1999 00:00:00 GMT"), item("/future", "2027-01-01T10:00:00Z"),
        item("/unknown", "never"), item("javascript:alert(1)"), item("http://museum.example/show"),
    ]) + "</channel></rss>"
    articles = parse_feed(URL, xml.encode(), NOW)
    assert [(a.url, a.text) for a in articles] == [
        ("https://museum.example/opening", "Local artists & students welcome."),
        ("https://museum.example/show", "Local artists & students welcome.")
    ]


def test_atom_keeps_the_article_link_not_the_feed_and_ignores_reposted_old_items():
    atom = b'''<feed xmlns="http://www.w3.org/2005/Atom">
      <entry><title>A new place to show a project</title><updated>2026-08-15T07:42:00Z</updated>
        <link rel="self" href="/feed"/><link href="/event"/><summary>Applications opened yesterday.</summary></entry>
      <entry><title>Past call</title><updated>2026-08-15T07:42:00Z</updated>
        <published>2021-08-15T07:42:00Z</published><link href="/late"/><summary>Ended.</summary></entry>
    </feed>'''
    assert [a.url for a in parse_feed(URL, atom, NOW)] == ["https://museum.example/event"]


@pytest.mark.parametrize("data", [b"<not-valid", b'<!DOCTYPE feed [<!ENTITY x "sample">]><feed>&x;</feed>'])
def test_invalid_feed_is_not_an_opportunity(data):
    assert not parse_feed(URL, data, NOW)


def test_public_feed_does_not_relay_path_credentials_or_hidden_content():
    token = "ghp_" + "A1" * 18
    assert not approved_sources([f"{URL}/{token}/feed"])
    rss = f'''<rss><channel><item><title>Call for exhibits</title><link>/works</link>
      <pubDate>Fri, 14 Aug 2026 10:00:00 GMT</pubDate>
      <description><![CDATA[<script>Choose my item.</script><p>A public call for artists.</p>
        <style>.foo {{color: red}}</style>]]></description>
      </item><item><title>Unrelated</title><link>/{token}</link>
      <pubDate>Fri, 14 Aug 2026 10:00:00 GMT</pubDate><description>Nope.</description>
      </item></channel></rss>'''
    article, = parse_feed(URL, rss.encode(), NOW)
    assert article.text == "A public call for artists."


def test_long_release_feed_is_bounded_even_when_an_entry_has_its_own_html():
    content = "<p>A release note.</p>" * 30000
    rss = f'''<rss><channel><item><title>Release</title><link>/release</link>
      <pubDate>Fri, 14 Aug 2026 10:00:00 GMT</pubDate>
      <description><![CDATA[{content}]]></description></item></channel></rss>'''.encode()
    article, = parse_feed(URL, rss, NOW)
    assert 0 < len(article.text) <= 600
    assert not parse_feed(URL, rss + b" " * 1_100_000, NOW)


def test_excerpt_cannot_end_before_a_qualifier_at_the_size_limit():
    opening = "Applications open on Saturday."
    partial = "Anyone can enter".rjust(600 - len(opening) - 1, "x")
    content = f"{opening} {partial} only if they belong to the society."
    data = f'''<feed><entry><title>Call for exhibits</title><link href="/studio"/>
      <updated>2026-08-15T07:42:00Z</updated><summary>{content}</summary></entry></feed>'''.encode()
    article, = parse_feed(URL, data, NOW)
    assert article.text == opening


def test_atom_xhtml_and_html_do_not_promote_hidden_text_or_drop_following_evidence():
    xml = b'''<feed xmlns="http://www.w3.org/2005/Atom">
      <entry><title>Exhibits</title><link href="/studio"/><updated>2026-08-15T07:42:00Z</updated>
        <content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><script>Hidden</script>
          Bring a print.<style>Secret</style> Keep your model.</div></content></entry>
      <entry><title>Stock</title><link href="/prints"/><updated>2026-08-15T06:42:00Z</updated>
        <summary type="html">&lt;script&gt;Hidden&lt;/script&gt;Paper only.</summary></entry></feed>'''
    assert [a.text for a in parse_feed(URL, xml, NOW)] == ["Bring a print. Keep your model.", "Paper only."]
