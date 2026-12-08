import { EOL } from "os"
import path from "path"
import { Effect } from "effect"
import { Global } from "@sente-ai/core/global"
import { effectCmd, fail } from "../effect-cmd"
import { UI } from "../ui"

type ProductDB = {
  products?: Record<string, string>
}

async function loadProducts(): Promise<Record<string, string>> {
  const file = path.join(Global.Path.config, "products.json")
  const text = await Bun.file(file)
    .text()
    .catch(() => undefined)
  if (!text) {
    throw new Error(`products.json not found at ${file}. Add product name → URL entries there.`)
  }
  const data = JSON.parse(text) as ProductDB
  return data.products ?? {}
}

function resolve(products: Record<string, string>, query: string): string | string[] | undefined {
  const q = query.trim().toLowerCase()
  for (const [name, url] of Object.entries(products)) {
    if (name.toLowerCase() === q) return url
  }
  const hits = Object.entries(products).filter(([name]) => name.toLowerCase().includes(q))
  if (hits.length === 1) return hits[0][1]
  if (hits.length > 1) return hits.map(([name, url]) => `${name} -> ${url}`)
  return undefined
}

async function openUrl(url: string) {
  const cmd = process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["cmd", "/c", "start", "", url] : ["xdg-open", url]
  const proc = Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" })
  await proc.exited
}

export const OpenCommand = effectCmd({
  command: "open [product]",
  describe: "open a product's official URL (reads products.json in the config dir)",
  instance: false,
  builder: (yargs) =>
    yargs
      .positional("product", {
        describe: "product name to open (omit to list all)",
        type: "string",
      })
      .option("print", {
        describe: "print the URL instead of opening it",
        type: "boolean",
        default: false,
      }),
  handler: Effect.fn("Cli.open")(function* (args) {
    const products = yield* Effect.promise(loadProducts)

    if (!args.product) {
      for (const name of Object.keys(products).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))) {
        process.stdout.write(`${name}\t${products[name]}${EOL}`)
      }
      return
    }

    const result = resolve(products, args.product)
    if (result === undefined) {
      return yield* fail(`No product matches "${args.product}". Run \`sente open\` to list.`)
    }
    if (Array.isArray(result)) {
      UI.println("Multiple matches:")
      for (const line of result) UI.println(`  ${line}`)
      return yield* fail(`"${args.product}" is ambiguous. Be more specific.`)
    }

    if (args.print) {
      process.stdout.write(result + EOL)
      return
    }
    UI.println(`Opening ${result}`)
    yield* Effect.promise(() => openUrl(result))
  }),
})
