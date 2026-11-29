[
  {
    "name": "Wikipedia",
    "enabled": true,
    "url": "https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=3&srsearch={query}",
    "headers": {}
  },
  {
    "name": "Wikipedia summary",
    "enabled": true,
    "url": "https://en.wikipedia.org/api/rest_v1/page/summary/{query}",
    "headers": {}
  },
  {
    "name": "My own service",
    "enabled": false,
    "url": "https://example.com/search?q={query}",
    "headers": { "Authorization": "Bearer ${MY_SERVICE_KEY}" }
  }
]
