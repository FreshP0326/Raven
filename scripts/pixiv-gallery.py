"""Read one authenticated illustration page using the local gallery-dl installation."""
import json
import random
import sys
from itertools import zip_longest
from urllib.parse import parse_qsl, urlsplit


def discovery(api, cursor):
    # Raven's exploration feed mixes related works from different artists.
    seeds = cursor.get("seeds", "").split()
    excluded = set(cursor.get("excluded", "").split())
    if not seeds:
        works = request(api, {"mode": "recommended"})["illusts"]
        authors = set()
        random.shuffle(works)
        excluded = {str(w["id"]) for w in works}
        for work in works:
            author = work["user"]["id"]
            if author not in authors and normalize(work, None):
                authors.add(author)
                seeds.append(str(work["id"]))

    streams = [api._call("/v2/illust/related", {"illust_id": seed, "filter": "for_ios"})["illusts"]
               for seed in seeds[:3]]
    recent = cursor.get("recent", "").split()
    seen = excluded.union(recent)
    counts = {}
    rows = []
    for group in zip_longest(*streams):
        for work in group:
            if not work or str(work["id"]) in seen:
                continue
            author = work["user"]["id"]
            if counts.get(author, 0) >= 2:
                continue
            row = normalize(work, None)
            if row:
                rows.append(row)
                seen.add(row["id"])
                recent.append(row["id"])
                counts[author] = counts.get(author, 0) + 1
        if len(rows) >= 48:
            break
    return {"rows": rows, "more": bool(rows or seeds[3:]), "cursor": {
        "seeds": " ".join(seeds[3:]), "excluded": " ".join(excluded),
        "recent": " ".join(recent[-500:])}}


def request(api, query):
    mode = query["mode"]
    offset = (query.get("page", 1) - 1) * 30
    params = {"offset": offset}
    if mode == "detail":
        return {"illusts": [api.illust_detail(query["id"])]}
    if mode == "latest":
        endpoint = "/v1/illust/new"
        params = {"content_type": "illust", "filter": "for_ios"}
        if query.get("lastId"):
            params["max_illust_id"] = query["lastId"]
    elif mode == "following":
        endpoint = "/v2/illust/follow"
        params["restrict"] = "all"
    elif mode == "recommended":
        endpoint = "/v1/illust/recommended"
        params = query.get("cursor") or {"content_type": "illust", "filter": "for_ios"}
    elif mode == "favorites":
        endpoint = "/v1/user/bookmarks/illust"
        api.login()
        params = {"user_id": api.user["id"], "restrict": "public"}
        if query.get("q"):
            params["tag"] = query["q"]
        if query.get("cursor"):
            params["max_bookmark_id"] = query["cursor"]["max_bookmark_id"]
    elif mode == "popular" or (mode == "search" and not query.get("q")):
        endpoint = "/v1/illust/ranking"
        default = "daily" if mode == "popular" else "weekly"
        params["mode"] = {"daily": "day", "weekly": "week", "monthly": "month"}[query.get("period", default)]
        if query.get("date"):
            params["date"] = query["date"]
    elif mode == "search" and query.get("userId"):
        endpoint = "/v1/user/illusts"
        params.update(user_id=query["userId"], type="illust")
    elif mode == "search":
        endpoint = "/v1/search/illust"
        params.update(word=query["q"], search_target="partial_match_for_tags",
                      sort="popular_desc" if query.get("sort") == "popular" else "date_desc")
        for key, target in (("from", "start_date"), ("to", "end_date")):
            if query.get(key):
                params[target] = query[key]
    else:
        raise ValueError("unknown mode")
    return api._call(endpoint, params)


def normalize(work, rank):
    if work.get("type") == "ugoira" or work.get("visible") is False or work.get("is_muted"):
        return None
    pages = work.get("meta_pages") or []
    original = (pages[0]["image_urls"].get("original") if pages
                else work["meta_single_page"].get("original_image_url"))
    images = work["image_urls"]
    return dict(id=str(work["id"]), title=work["title"], userName=work["user"]["name"],
                userId=str(work["user"]["id"]), tags=[tag["name"] for tag in work["tags"]],
                url=images.get("medium") or images.get("large"), original=original,
                width=work["width"], height=work["height"], pageCount=work["page_count"],
                xRestrict=work["x_restrict"], bookmarkCount=work["total_bookmarks"], rank=rank)


def main():
    from gallery_dl import config, extractor
    from pathlib import Path
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from gallery_local import select_site
    select_site("pixiv")
    query = json.load(sys.stdin)
    config.set(("extractor",), "timeout", 10)
    config.set(("extractor",), "retries", 1)
    config.set(("extractor",), "proxy-env", False)
    if query.get("proxy"):
        config.set(("extractor",), "proxy", query["proxy"])
    # Let gallery-dl manage its own OAuth cache. Do not export credentials to Raven.
    client = extractor.find("https://www.pixiv.net/ranking.php")
    client.initialize()
    if query["mode"] == "discovery":
        print(json.dumps(discovery(client.api, query.get("cursor") or {}), ensure_ascii=False))
        return
    data = request(client.api, query)
    works = data["illusts"]
    if not isinstance(works, list):
        raise ValueError("invalid illustration page")
    cursor = dict(parse_qsl(urlsplit(data.get("next_url") or "").query))
    result = {"rows": [], "more": bool(cursor)}
    if query["mode"] == "latest" and works:
        # Pixiv sometimes omits next_url on a non-empty first page.
        tail = str(works[-1]["id"])
        if not query.get("lastId") or int(tail) < int(query["lastId"]):
            result.update(nextId=tail, more=True)
        else:
            result["more"] = False
    if query["mode"] in ("recommended", "favorites") and cursor:
        result["cursor"] = cursor
    for i, work in enumerate(works):
        if query["mode"] == "latest" and (work.get("x_restrict") or
                (query.get("lastId") and int(work["id"]) >= int(query["lastId"]))):
            continue
        rank = (query["page"] - 1) * 30 + i + 1 if query["mode"] == "popular" else None
        row = normalize(work, rank)
        if row:
            result["rows"].append(row)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except ModuleNotFoundError:
        sys.exit(2)
    except Exception as error:
        # Do not forward library exceptions, which can include account information.
        sys.exit(3 if type(error).__name__ == "AuthenticationError" else 4)
