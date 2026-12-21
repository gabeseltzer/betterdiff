// A throwaway repository to try the review of a branch that was rebased and amended after it was
// viewed: `node scripts/demo-repo.mjs [dir]` (default .vscode-test/demo-repo, made anew each time).
//
// `feature` has three commits on `master`. They are written, noted as viewed (in
// .git/betterdiff-demo.json: an Extension Development Host started with BETTERDIFF_DEMO marks them
// viewed from it, see src/demo.ts), and then master moves on and the branch is rebased onto it:
//   1. "Add discounts to the cart"   amended: cart.ts changed in two places, discount.ts as it was
//   2. "Format prices with a currency"   only rebased: stays viewed
//   3. "Say what was saved on the receipt"   amended: one line changed, a file added
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.vscode-test', 'demo-repo'));
fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
fs.mkdirSync(dir, { recursive: true });

const env = { ...process.env, GIT_AUTHOR_NAME: 'Demo', GIT_AUTHOR_EMAIL: 'demo@example.com', GIT_COMMITTER_NAME: 'Demo', GIT_COMMITTER_EMAIL: 'demo@example.com' };
const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, env, encoding: 'utf8' }).trim();
const write = (files) => {
	for (const [name, text] of Object.entries(files)) {
		const file = path.join(dir, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text.replace(/^\n/, ''));
	}
};
const commit = (message, files = {}) => {
	write(files);
	git('add', '-A');
	git('commit', '-q', '-m', message);
	return git('rev-parse', 'HEAD');
};

git('init', '-q', '-b', 'master');
git('config', 'user.name', 'Demo');
git('config', 'user.email', 'demo@example.com');
git('config', 'core.autocrlf', 'false');
git('config', 'gc.auto', '0');

// --- master ---------------------------------------------------------------------------------

const cart = (head, total) => `
${head}
export interface Item {
	name: string;
	/** in cents */
	price: number;
	quantity: number;
}

export class Cart {
	private readonly items: Item[] = [];

	add(item: Item): void {
		const same = this.items.find((i) => i.name === item.name);
		if (same) {
			same.quantity += item.quantity;
		} else {
			this.items.push({ ...item });
		}
	}

	remove(name: string): void {
		const at = this.items.findIndex((i) => i.name === name);
		if (at !== -1) {
			this.items.splice(at, 1);
		}
	}

	list(): readonly Item[] {
		return this.items;
	}

	subtotal(): number {
		return this.items.reduce((sum, i) => sum + i.price * i.quantity, 0);
	}
${total}}
`;
const HEAD_1 = '// The cart of a shop: what is in it and what it comes to.';
const HEAD_2 = `// The cart of a shop: what is in it and what it comes to.
//
// Prices are whole cents everywhere: nothing here is a fraction of one.
export const MAX_QUANTITY = 99;
`;
const TOTAL_PLAIN = `
	total(): number {
		return this.subtotal();
	}
`;
const format = (body) => `
// How a price is written.
${body}`;
const FORMAT_PLAIN = `export function price(cents: number): string {
	return (cents / 100).toFixed(2);
}
`;
const receipt = (lines) => `
import type { Cart } from './cart';
import { price } from './format';

export function receipt(cart: Cart): string {
	const lines = cart.list().map((i) => \`\${i.quantity} x \${i.name}  \${price(i.price * i.quantity)}\`);
${lines}	return lines.join('\\n');
}
`;
const RECEIPT_PLAIN = `	lines.push(\`Total  \${price(cart.total())}\`);
`;

commit('A cart, its prices and its receipt', {
	'README.md': '# Shop\n\nA cart, how its prices are written, and its receipt.\n',
	'src/cart.ts': cart(HEAD_1, TOTAL_PLAIN),
	'src/format.ts': format(FORMAT_PLAIN),
	'src/receipt.ts': receipt(RECEIPT_PLAIN),
});

// --- feature, as it is viewed -----------------------------------------------------------------

git('switch', '-q', '-c', 'feature');

const DISCOUNT = `
// What a discount takes off a price.
export interface Discount {
	/** what the customer types */
	code: string;
	/** 0 to 100 */
	percent: number;
}

export function discounted(cents: number, discount: Discount | undefined): number {
	if (!discount) {
		return cents;
	}
	return Math.round(cents * (100 - discount.percent) / 100);
}
`;
const TOTAL_DISCOUNT_OLD = `
	private discount: Discount | undefined;

	apply(discount: Discount): void {
		this.discount = discount;
	}

	total(): number {
		return discounted(this.subtotal(), this.discount);
	}
`;
const IMPORT = `import { type Discount, discounted } from './discount';\n`;
const FORMAT_CURRENCY = `export function price(cents: number, currency = 'EUR'): string {
	return new Intl.NumberFormat('en', { style: 'currency', currency }).format(cents / 100);
}
`;
const RECEIPT_SAVED_OLD = `	const saved = cart.subtotal() - cart.total();
	if (saved > 0) {
		lines.push(\`Discount  -\${price(saved)}\`);
	}
	lines.push(\`Total  \${price(cart.total())}\`);
`;

const viewed = [
	commit('Add discounts to the cart', { 'src/discount.ts': DISCOUNT, 'src/cart.ts': cart(IMPORT + HEAD_1, TOTAL_DISCOUNT_OLD) }),
	commit('Format prices with a currency', { 'src/format.ts': format(FORMAT_CURRENCY) }),
	commit('Say what was saved on the receipt', { 'src/receipt.ts': receipt(RECEIPT_SAVED_OLD) }),
];
// the commits as they were viewed stay in the repository, whatever is tidied away
viewed.forEach((sha, i) => git('update-ref', `refs/betterdiff-demo/viewed-${i + 1}`, sha));

// --- master moves on, and the branch is rebased onto it ----------------------------------------

git('switch', '-q', 'master');
commit('Cap the quantity of an item', {
	'README.md': '# Shop\n\nA cart, how its prices are written, and its receipt.\n\nAn item is in the cart at most 99 times.\n',
	'src/cart.ts': cart(HEAD_2, TOTAL_PLAIN).replace('same.quantity += item.quantity;', 'same.quantity = Math.min(MAX_QUANTITY, same.quantity + item.quantity);'),
});
git('switch', '-q', '-C', 'feature');

const amend = (sha, files) => {
	git('cherry-pick', sha);
	if (files) {
		write(files);
		git('add', '-A');
		git('commit', '-q', '--amend', '--no-edit');
	}
};
const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8');

// 1: the discount is kept only while it is valid, and a total is never negative
git('cherry-pick', viewed[0]);
write({
	'src/cart.ts': read('src/cart.ts')
		.replace(`	apply(discount: Discount): void {
		this.discount = discount;
	}
`, `	/** A discount of more than everything, or of less than nothing, is not one. */
	apply(discount: Discount): boolean {
		if (discount.percent < 0 || discount.percent > 100) {
			return false;
		}
		this.discount = discount;
		return true;
	}

	clearDiscount(): void {
		this.discount = undefined;
	}
`)
		.replace('return discounted(this.subtotal(), this.discount);', 'return Math.max(0, discounted(this.subtotal(), this.discount));'),
});
git('add', '-A');
git('commit', '-q', '--amend', '--no-edit');
// 2: as it was
amend(viewed[1]);
// 3: the code is on the receipt too
amend(viewed[2], {
	'src/receipt.ts': read('src/receipt.ts').replace('lines.push(`Discount  -${price(saved)}`);', 'lines.push(`Discount (${code(cart)})  -${price(saved)}`);').replace(`import { price } from './format';`, `import { code } from './code';\nimport { price } from './format';`),
	'src/code.ts': `
import type { Cart } from './cart';

// The discount's code as the receipt has it.
export function code(cart: Cart): string {
	return cart.total() < cart.subtotal() ? 'code applied' : '';
}
`,
});

fs.writeFileSync(path.join(dir, '.git', 'betterdiff-demo.json'), JSON.stringify({ id: `${Date.now()}`, branch: 'feature', viewed }, undefined, '\t'));
console.log(`${dir}\n${git('log', '--oneline', '--graph', 'master', 'feature')}`);
