// Semantic tokens of one provider, written again for another's legend. No vscode import, so the
// unit tests use it.
//
// A provider's tokens are numbers: five per token (lines down from the token before, characters
// from it or from the start of the line, length, the index of its type in the provider's legend,
// and its modifiers as a set of bits, one per entry of the legend). The legend is fixed when a
// provider registers, so tokens passed on from another provider have to be numbered again.

export interface Legend {
	readonly tokenTypes: readonly string[];
	readonly tokenModifiers: readonly string[];
}

// the language server protocol's own, which most providers stay within
const STANDARD_TYPES = [
	'namespace', 'type', 'class', 'enum', 'interface', 'struct', 'typeParameter', 'parameter', 'variable', 'property', 'enumMember', 'event',
	'function', 'method', 'macro', 'keyword', 'modifier', 'comment', 'string', 'number', 'regexp', 'operator', 'decorator',
];
const STANDARD_MODIFIERS = ['declaration', 'definition', 'readonly', 'static', 'deprecated', 'abstract', 'async', 'modification', 'documentation', 'defaultLibrary'];

/** a token's modifiers are the bits of one 32-bit number */
const MAX_MODIFIERS = 32;

/** A legend that takes in the names of every legend it translates from. */
export class GrowingLegend implements Legend {
	readonly tokenTypes = [...STANDARD_TYPES];
	readonly tokenModifiers = [...STANDARD_MODIFIERS];

	/**
	 * Adds the names of `other` that are new here; true when there were any. A modifier past the
	 * thirty-second has no bit to be, and is left out.
	 */
	include(other: Legend): boolean {
		let grew = false;
		for (const type of other.tokenTypes) {
			if (!this.tokenTypes.includes(type)) {
				this.tokenTypes.push(type);
				grew = true;
			}
		}
		for (const modifier of other.tokenModifiers) {
			if (!this.tokenModifiers.includes(modifier) && this.tokenModifiers.length < MAX_MODIFIERS) {
				this.tokenModifiers.push(modifier);
				grew = true;
			}
		}
		return grew;
	}

	/**
	 * Tokens numbered by `from`, numbered by this legend. A token whose type this legend doesn't
	 * have (`include` it first) is dropped, and so is a modifier it doesn't have.
	 */
	translate(data: Uint32Array, from: Legend): Uint32Array {
		const types = from.tokenTypes.map((type) => this.tokenTypes.indexOf(type));
		const modifiers = from.tokenModifiers.map((modifier) => this.tokenModifiers.indexOf(modifier));
		const out = new Uint32Array(data.length);
		let length = 0;
		// where the token read is, and the last one written: a dropped token's distance goes to the next
		let line = 0;
		let character = 0;
		let writtenLine = 0;
		let writtenCharacter = 0;
		for (let i = 0; i + 4 < data.length; i += 5) {
			character = data[i] === 0 ? character + data[i + 1] : data[i + 1];
			line += data[i];
			const type = types[data[i + 3]] ?? -1;
			if (type < 0) {
				continue;
			}
			let bits = 0;
			for (let bit = 0; bit < modifiers.length && bit < MAX_MODIFIERS; bit++) {
				if (data[i + 4] & (1 << bit) && modifiers[bit] >= 0) {
					bits |= 1 << modifiers[bit];
				}
			}
			out.set([line - writtenLine, line === writtenLine ? character - writtenCharacter : character, data[i + 2], type, bits >>> 0], length);
			writtenLine = line;
			writtenCharacter = character;
			length += 5;
		}
		return out.subarray(0, length);
	}
}
