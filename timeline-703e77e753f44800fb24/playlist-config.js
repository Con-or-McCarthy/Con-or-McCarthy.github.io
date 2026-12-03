/* Optional. Leave it empty and the playlist export still works — it gives you
   a list to copy and walks you through the songs one search at a time.

   Fill it in and the export can make a real Spotify playlist for you:

     1. open https://developer.spotify.com/dashboard and create an app
        (any name; "Web API" is the only thing it needs);
     2. add a redirect URI that is exactly where this game is served from,
        with spotify-callback.html on the end. Do not type it from memory:
        open the game, press "Export the playlist", and the panel prints the
        exact line to paste. Locally that is
            http://127.0.0.1:8800/app/spotify-callback.html
        Add one redirect URI per place you serve the game from.
     3. copy the Client ID in here.

   There is no client secret: the page uses PKCE, so the id is safe to ship. */
export const spotifyClientId = "7ba2df4cd1e046d796bf0a9f3fcb8fcc";
