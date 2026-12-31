![GIF of 21ID logo with 360 Spinning animation](./misc/images/21id.gif)

# 21ID Serverless

Hosting for 21ID mini-apps at `<slug>.21app.uz` and on custom domains: static files and an 
optional Bun server with its own SQLite database and key-value store, run in gVisor containers. 
The repository also has the SDK (`@21id/app`) and the `21id` command.

Documentation: [guide for app developers](https://docs.21id.uz), [development](./docs/development.md), 
[local demo](./dev/README.md), [deployment](./deploy/README.md)

## Quick start

There is no release yet, so install the command from source. It needs [Bun](https://bun.sh) 1.4.5 
or newer, and a 21ID app with 21ID hosting registered at [app.21id.uz](https://app.21id.uz).

```sh
git clone https://github.com/21id/serverless
cd serverless && bun install
(cd packages/cli && bun link)   # puts `21id` on your PATH
cd ..

21id init my-app && cd my-app && bun install   # the SDK comes from ./vendor
21id dev                        # local portal with a made-up student; Ctrl+C stops it
21id login && 21id link
21id deploy
```

All commands: [CLI guide](https://docs.21id.uz/en/cli-sdk/cli), [SDK](./packages/sdk/README.md).


## Contributing
We'd love for you to create **pull requests to the main branch**. 
Latest releases are created from the _main branch_ too.

You can find our plans for the future releases, needed fixes, mentioned bugs and 
other things in the repository
[Issues](https://github.com/21id/serverless/issues)


## Contact us
- [21ID Telegram Channel](https://t.me/ident21)
- [21ID GitHub Organization](https://github.com/21id)
- [Emil aka. lunnaholy (kristana)](https://t.me/lunnaholy)
- [Aleksey aka. megaplov aka. (daemonpr)](https://t.me/megaplov)

## License

[MIT](./LICENSE). Not covered: the 21ID and School 21 names, logos and card artwork, and third-party fonts and images, which keep their own terms.
