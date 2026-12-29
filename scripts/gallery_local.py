"""Run gallery-dl with only the selected site's local authorization settings."""
import json
import sys
import os

from gallery_dl import config, extractor, main

KEYS = {
    "pixiv": ("refresh-token",),
    "danbooru": ("username", "password"),
    "gelbooru": ("user-id", "api-key"),
    "bluesky": ("username", "password"),
    "twitter": ("cookies",), "instagram": ("cookies",), "bilibili": ("cookies",),
    "behance": ("cookies",), "artstation": ("cookies",), "pinterest": ("cookies",),
}
PRIVATE = {
    "twitter": "https://x.com/home/following",
    "bluesky": "https://bsky.app/saved",
    "instagram": "https://www.instagram.com/your_instagram_activity/saved/",
    "danbooru": "https://danbooru.donmai.us/posts?tags=rating%3Ag",
    "gelbooru": "https://gelbooru.com/index.php?page=post&s=list&tags=rating%3Ageneral",
}


def options(site):
    # Browser profiles and shared extractor defaults are outside this connection.
    values = {key: config.get(("extractor", site), key) for key in KEYS[site]}
    if not all(values.values()):
        return {}
    cookies = values.get("cookies")
    if isinstance(cookies, str):
        cookies = os.path.expanduser(os.path.expandvars(cookies))
        if not os.path.isfile(cookies):
            return {}
        values["cookies"] = cookies
    elif cookies is not None and not isinstance(cookies, dict):
        return {}
    return values


def select_site(site):
    config.load()
    settings = options(site)
    config.clear()
    config.set(("extractor",), site, settings)
    config.set(("extractor",), "cookies-update", False)
    config.set(("extractor",), "input", False)
    return bool(settings)


def verify(site):
    if not select_site(site):
        sys.exit(20)
    proxy = json.load(sys.stdin).get("proxy")
    config.set(("extractor",), "timeout", 12)
    config.set(("extractor",), "retries", 0)
    config.set(("extractor",), "proxy-env", False)
    if proxy:
        config.set(("extractor",), "proxy", proxy)
    if site not in PRIVATE:
        print("configured")
        return
    client = extractor.find(PRIVATE[site])
    if site in ("danbooru", "gelbooru"):
        client.initialize()
    if site == "danbooru":
        if not client.request_json(client.root + "/profile.json").get("id"):
            sys.exit(21)
    elif site == "gelbooru":
        if not client._api_request({"limit": 1, "tags": "rating:general"}):
            sys.exit(22)
    else:
        from gallery_dl.extractor.common import Message
        if not any(msg[0] == Message.Url for msg in client):
            sys.exit(22)
    print("verified")


if __name__ == "__main__":
    try:
        action = sys.argv[1]
        if action == "list":
            config.load()
            print(json.dumps(["x" if site == "twitter" else site for site in KEYS if options(site)]))
        else:
            site = "twitter" if sys.argv[2] == "x" else sys.argv[2]
            if action == "verify":
                verify(site)
            elif action == "run":
                if site != "public":
                    select_site(site)
                del sys.argv[1:3]
                sys.exit(main())
    except Exception as exc:
        code = getattr(exc, "status", None)
        if code == 429:
            sys.exit(23)
        if code in (401, 403) or type(exc).__name__ in ("AuthenticationError", "AuthRequired", "AuthorizationError"):
            sys.exit(21)
        sys.exit(24)

