import {
    ParsingError,
    XmlParserCDATANode,
    XmlParserCommentNode,
    XmlParserDocumentTypeNode,
    XmlParserElementNode,
    XmlParserNode,
    XmlParserProcessingInstructionNode,
    XmlParserTextNode
} from 'xml-parser-xo';

export type XmlParserContentNode =
    XmlParserTextNode |
    XmlParserCDATANode |
    XmlParserCommentNode |
    XmlParserDocumentTypeNode;

export type XmlStreamVisitor = {
    onDeclaration(node: XmlParserProcessingInstructionNode, excluded: boolean): void;
    onElementStart(node: XmlParserElementNode, excluded: boolean, selfClosing: boolean): void;
    onElementClose(node: XmlParserElementNode, excluded: boolean): void;
    onContent(node: XmlParserContentNode, excluded: boolean): void;
    onProcessingInstruction(node: XmlParserProcessingInstructionNode, excluded: boolean): void;
};

export type XmlStreamParserOptions = {
    filter?: (node: XmlParserNode) => boolean;
    strictMode?: boolean;
    excludedRecorder?: BitBuffer;
    excludedReader?: BitReader;
    mutationRecorder?: Map<number, XmlStreamMutation>;
    mutationReplay?: Map<number, XmlStreamMutation>;
};

/**
 * Sparse record of fields mutated by a `filter` during the metadata pass.
 * Only changed nodes are stored and replayed in the formatting pass so the
 * document tree never needs to be materialized.
 */
export type XmlStreamMutation = {
    name?: { value: string };
    content?: { value: string };
    attributes?: Array<[string, unknown]> | null;
    injectedChildren?: XmlParserNode[];
};

type NodeSnapshot = {
    name?: string;
    content?: string;
    attributes?: Array<[string, unknown]>;
};

const hasOwn = Object.prototype.hasOwnProperty;

function snapshotAttributes(value: unknown): Array<[string, unknown]> | undefined {
    if (!value || typeof value !== 'object') {
        return;
    }
    const attributes = value as Record<string, unknown>;
    return Object.keys(attributes).map((key) => [key, attributes[key]]);
}

function snapshotNode(node: XmlParserNode): NodeSnapshot {
    const record = node as Record<string, unknown>;
    return {
        name: hasOwn.call(record, 'name') ? record.name as string : undefined,
        content: hasOwn.call(record, 'content') ? record.content as string : undefined,
        attributes: snapshotAttributes(record.attributes)
    };
}

function diffNode(node: XmlParserNode, snapshot: NodeSnapshot): XmlStreamMutation {
    const record = node as Record<string, unknown>;
    const mutation: XmlStreamMutation = {};
    if (record.name !== snapshot.name) {
        mutation.name = { value: record.name as string };
    }
    if (record.content !== snapshot.content) {
        mutation.content = { value: record.content as string };
    }
    const attributes = record.attributes;
    if (attributes && typeof attributes === 'object') {
        const keys = Object.keys(attributes);
        const previous = snapshot.attributes;
        let unchanged = !!previous && previous.length === keys.length;
        if (unchanged) {
            for (let i = 0; i < keys.length; i++) {
                const key = keys[i];
                if (previous![i][0] !== key ||
                    previous![i][1] !== (attributes as Record<string, unknown>)[key]) {
                    unchanged = false;
                    break;
                }
            }
        }
        if (!unchanged) {
            mutation.attributes = keys.map((key) => [
                key,
                (attributes as Record<string, unknown>)[key]
            ]);
        }
    } else if (snapshot.attributes) {
        mutation.attributes = null;
    }
    return mutation;
}

function applyNodeMutation(node: XmlParserNode, mutation: XmlStreamMutation): void {
    const record = node as Record<string, unknown>;
    if (mutation.name) {
        record.name = mutation.name.value;
    }
    if (mutation.content) {
        record.content = mutation.content.value;
    }
    if (mutation.attributes === null) {
        record.attributes = null;
    } else if (mutation.attributes) {
        if (!record.attributes || typeof record.attributes !== 'object') {
            record.attributes = {};
        }
        const attributes = record.attributes as Record<string, unknown>;
        Object.keys(attributes).forEach((key) => delete attributes[key]);
        mutation.attributes.forEach(([key, value]) => {
            if (key === '__proto__') {
                Object.defineProperty(attributes, key, {
                    value,
                    configurable: true,
                    enumerable: true,
                    writable: true
                });
            } else {
                attributes[key] = value;
            }
        });
    }
}

function hasMutation(mutation: XmlStreamMutation): boolean {
    return !!mutation.name ||
        !!mutation.content ||
        mutation.attributes !== undefined ||
        !!mutation.injectedChildren;
}

const ELEMENT_START = /<([^?!</>\s]+)\s*/y;
const PI_START = /<\?([^?!</>\s]+)\s*/y;
const PI_CLOSE = /\?>/y;
const TAG_CLOSE = /\??>/y;
const SELF_CLOSING = /\s*\/>/y;
const CLOSING_LOOSE = /<\/[^?!</>\s]+\s*>/y;
const CLOSING_STRICT = /<\/([^?!</>\s]+)\s*>/y;
const COMMENT = /<!--[\s\S]*?-->/y;
const TEXT = /[^<]+/y;
const WHITESPACE = /\s*/y;
const ATTRIBUTE = /([^=]+)=\s*("[^"]*"|'[^']*'|[^>\s]+)\s*/y;
const DOCTYPE_PATTERNS = [
    /<!DOCTYPE\s+\S+\s+SYSTEM[^>]*>/y,
    /<!DOCTYPE\s+\S+\s+PUBLIC[^>]*>/y,
    /<!DOCTYPE\s+\S+\s*\[[^\]]*\]>/y,
    /<!DOCTYPE\s+\S+\s*>/y
];

type Attribute = {
    name: string;
    value: string;
};

function stripQuotes(value: string): string {
    return value.replace(/^['"]|['"]$/g, '');
}

/**
 * Growable bit buffer that supports writing bits and updating previously
 * reserved positions.
 */
export class BitBuffer {
    private chunks: Uint8Array[] = [];
    private current = new Uint8Array(4096);
    private currentByte = 0;
    private bitInByte = 0;
    private totalBits = 0;

    write(value: boolean): number {
        const index = this.totalBits++;
        if (value) {
            this.current[this.currentByte] |= (1 << this.bitInByte);
        }
        this.bitInByte++;
        if (this.bitInByte === 8) {
            this.bitInByte = 0;
            this.currentByte++;
            if (this.currentByte === this.current.length) {
                this.chunks.push(this.current);
                this.current = new Uint8Array(4096);
                this.currentByte = 0;
            }
        }
        return index;
    }

    set(index: number, value: boolean): void {
        const byteIndex = index >> 3;
        const chunkIndex = Math.floor(byteIndex / 4096);
        const offset = byteIndex % 4096;
        const chunk = chunkIndex === this.chunks.length ? this.current : this.chunks[chunkIndex];
        const mask = 1 << (index & 7);
        if (value) {
            chunk[offset] |= mask;
        } else {
            chunk[offset] &= ~mask;
        }
    }

    toReader(): BitReader {
        const usedBytes = this.currentByte + (this.bitInByte > 0 ? 1 : 0);
        const chunks = this.chunks.slice();
        if (usedBytes > 0) {
            chunks.push(this.current.slice(0, usedBytes));
        }
        return new BitReader(chunks, this.totalBits);
    }
}

export class BitReader {
    private chunkIndex = 0;
    private byteIndex = 0;
    private bitIndex = 0;
    private consumed = 0;

    constructor(private chunks: Uint8Array[], private totalBits: number) {
    }

    read(): boolean {
        if (this.consumed >= this.totalBits) {
            return false;
        }
        const chunk = this.chunks[this.chunkIndex];
        const value = (chunk[this.byteIndex] & (1 << this.bitIndex)) !== 0;
        this.consumed++;
        this.bitIndex++;
        if (this.bitIndex === 8) {
            this.bitIndex = 0;
            this.byteIndex++;
            if (this.byteIndex === chunk.length) {
                this.chunkIndex++;
                this.byteIndex = 0;
            }
        }
        return value;
    }
}

/**
 * Streaming XML parser that emits nodes as they are parsed instead of
 * materializing the complete document tree. It mirrors the parsing behavior of
 * xml-parser-xo so formatting output remains identical.
 */
export class XmlStreamParser {
    private readonly input: string;
    private position = 0;
    private readonly visitor: XmlStreamVisitor;
    private readonly filter?: (node: XmlParserNode) => boolean;
    private readonly strictMode: boolean;
    private readonly excludedRecorder?: BitBuffer;
    private readonly excludedReader?: BitReader;
    private readonly mutationRecorder?: Map<number, XmlStreamMutation>;
    private readonly mutationReplay?: Map<number, XmlStreamMutation>;
    private pendingInjectedChildren?: XmlParserNode[];
    private nodeIndex = 0;

    constructor(xml: string, options: XmlStreamParserOptions, visitor: XmlStreamVisitor) {
        this.input = xml.trim();
        this.visitor = visitor;
        this.filter = options.filter;
        this.strictMode = options.strictMode === true;
        this.excludedRecorder = options.excludedRecorder;
        this.excludedReader = options.excludedReader;
        this.mutationRecorder = options.mutationRecorder;
        this.mutationReplay = options.mutationReplay;
    }

    parse(): void {
        const declaration = this.readProcessingInstruction();
        if (declaration) {
            this.visitor.onDeclaration(declaration.node, declaration.excluded);
        }

        let documentRootNode: XmlParserElementNode | undefined;

        while (true) {
            this.skipWhitespace();
            let childType: XmlParserNode['type'] | undefined;

            const element = this.readElement(true);
            if (element) {
                childType = 'Element';
                if (documentRootNode) {
                    throw new Error('Found multiple root nodes');
                }
                documentRootNode = element;
            } else {
                const comment = this.readComment();
                if (comment) {
                    this.visitor.onContent(comment.node, comment.excluded);
                    childType = 'Comment';
                } else {
                    const doctype = this.readDoctype();
                    if (doctype) {
                        this.visitor.onContent(doctype.node, doctype.excluded);
                        childType = 'DocumentType';
                    } else {
                        const pi = this.readProcessingInstruction();
                        if (pi) {
                            this.visitor.onProcessingInstruction(pi.node, pi.excluded);
                            childType = 'ProcessingInstruction';
                        }
                    }
                }
            }

            if (!childType) {
                break;
            }
        }

        if (!documentRootNode) {
            throw new ParsingError('Failed to parse XML', 'Root Element not found');
        }

        if (this.position !== this.input.length) {
            throw new ParsingError('Failed to parse XML', 'Not Well-Formed XML');
        }
    }

    private readElement(matchRoot: boolean): XmlParserElementNode | undefined {
        const m = this.match(ELEMENT_START);
        if (!m) {
            return;
        }

        const node: XmlParserElementNode = {
            type: 'Element',
            name: m[1],
            attributes: {},
            children: []
        };

        while (!this.eos() && !this.is('>') && !this.is('?>') && !this.is('/>')) {
            const attribute = this.readAttribute();
            if (!attribute) {
                return;
            }
            if (attribute.name === '__proto__') {
                Object.defineProperty(node.attributes, attribute.name, {
                    value: attribute.value,
                    configurable: true,
                    enumerable: true,
                    writable: true
                });
            } else {
                node.attributes[attribute.name] = attribute.value;
            }
        }

        const selfClosing = !!this.match(SELF_CLOSING);
        const excluded = this.computeExcluded(node, matchRoot, selfClosing);

        if (selfClosing) {
            node.children = null;
            this.visitor.onElementStart(node, excluded, true);
            return node;
        }

        this.match(TAG_CLOSE);
        this.visitor.onElementStart(node, excluded, false);
        if (this.pendingInjectedChildren) {
            const injectedChildren = this.pendingInjectedChildren;
            this.pendingInjectedChildren = undefined;
            this.emitSyntheticNodes(injectedChildren);
        }

        while (this.readNextChild()) {
            // Children are emitted to the visitor as they are parsed.
        }

        if (this.strictMode) {
            const closing = this.match(CLOSING_STRICT);
            if (!closing || closing[1] !== node.name) {
                throw new ParsingError('Failed to parse XML', `Closing tag not matching "</${node.name}>"`);
            }
        } else {
            this.match(CLOSING_LOOSE);
        }

        this.visitor.onElementClose(node, excluded);
        return node;
    }

    private readNextChild(): boolean {
        if (this.readElement(false)) {
            return true;
        }

        const text = this.readText();
        if (text) {
            this.visitor.onContent(text.node, text.excluded);
            return true;
        }

        const comment = this.readComment();
        if (comment) {
            this.visitor.onContent(comment.node, comment.excluded);
            return true;
        }

        const cdata = this.readCDATA();
        if (cdata) {
            this.visitor.onContent(cdata.node, cdata.excluded);
            return true;
        }

        const pi = this.readProcessingInstruction();
        if (pi) {
            this.visitor.onProcessingInstruction(pi.node, pi.excluded);
            return true;
        }

        return false;
    }

    private readProcessingInstruction(): {node: XmlParserProcessingInstructionNode; excluded: boolean} | undefined {
        const m = this.match(PI_START);
        if (!m) {
            return;
        }

        const endMarkerIndex = this.input.indexOf('?>', this.position);
        if (endMarkerIndex === -1) {
            throw new ParsingError('Failed to parse XML', 'ProcessingInstruction closing tag not found');
        }

        const node: XmlParserProcessingInstructionNode = {
            name: m[1],
            type: 'ProcessingInstruction',
            content: this.input.substring(this.position, endMarkerIndex).trim()
        };
        this.position = endMarkerIndex;
        this.match(PI_CLOSE);

        return {
            node,
            excluded: this.computeExcluded(node, false)
        };
    }

    private readDoctype(): {node: XmlParserDocumentTypeNode; excluded: boolean} | undefined {
        for (const pattern of DOCTYPE_PATTERNS) {
            const m = this.match(pattern);
            if (m) {
                const node: XmlParserDocumentTypeNode = {
                    type: 'DocumentType',
                    content: m[0]
                };
                return {
                    node,
                    excluded: this.computeExcluded(node, false)
                };
            }
        }
    }

    private readCDATA(): {node: XmlParserCDATANode; excluded: boolean} | undefined {
        if (!this.input.startsWith('<![CDATA[', this.position)) {
            return;
        }

        const endMarkerIndex = this.input.indexOf(']]>', this.position);
        if (endMarkerIndex === -1) {
            return;
        }

        const endPosition = endMarkerIndex + 3;
        const node: XmlParserCDATANode = {
            type: 'CDATA',
            content: this.input.substring(this.position, endPosition)
        };
        this.position = endPosition;
        return {
            node,
            excluded: this.computeExcluded(node, false)
        };
    }

    private readComment(): {node: XmlParserCommentNode; excluded: boolean} | undefined {
        const m = this.match(COMMENT);
        if (!m) {
            return;
        }

        const node: XmlParserCommentNode = {
            type: 'Comment',
            content: m[0]
        };
        return {
            node,
            excluded: this.computeExcluded(node, false)
        };
    }

    private readText(): {node: XmlParserTextNode; excluded: boolean} | undefined {
        const m = this.match(TEXT);
        if (!m) {
            return;
        }

        const node: XmlParserTextNode = {
            type: 'Text',
            content: m[0]
        };
        return {
            node,
            excluded: this.computeExcluded(node, false)
        };
    }

    private readAttribute(): Attribute | undefined {
        const m = this.match(ATTRIBUTE);
        if (!m) {
            return;
        }

        return {
            name: m[1].trim(),
            value: stripQuotes(m[2].trim())
        };
    }

    private computeExcluded(node: XmlParserNode, matchRoot: boolean, selfClosing = false): boolean {
        this.pendingInjectedChildren = undefined;
        if (matchRoot) {
            return false;
        }
        const index = this.nodeIndex++;
        if (this.mutationReplay) {
            const mutation = this.mutationReplay.get(index);
            if (mutation) {
                applyNodeMutation(node, mutation);
                this.pendingInjectedChildren = mutation.injectedChildren;
            }
        }
        if (this.excludedReader) {
            return this.excludedReader.read();
        }
        const snapshot = this.filter && this.mutationRecorder ? snapshotNode(node) : undefined;
        const excluded = this.filter ? this.filter(node) === false : false;
        if (this.excludedRecorder) {
            this.excludedRecorder.write(excluded);
        }
        let injectedChildren: XmlParserNode[] | undefined;
        if (!selfClosing && this.filter && node.type === 'Element') {
            const children = (node as XmlParserElementNode).children;
            if (Array.isArray(children) && children.length > 0) {
                injectedChildren = children.slice();
                this.pendingInjectedChildren = injectedChildren;
            }
        }
        if (snapshot) {
            const mutation = diffNode(node, snapshot);
            if (injectedChildren) {
                mutation.injectedChildren = injectedChildren;
            }
            if (hasMutation(mutation)) {
                this.mutationRecorder!.set(index, mutation);
            }
        }
        return excluded;
    }

    private emitSyntheticNodes(nodes: XmlParserNode[]): void {
        for (const child of nodes) {
            if (child.type === 'Element') {
                const element = child as XmlParserElementNode;
                const children = element.children;
                const selfClosing = children === null;
                this.visitor.onElementStart(element, false, selfClosing);
                if (!selfClosing) {
                    if (Array.isArray(children) && children.length > 0) {
                        this.emitSyntheticNodes(children);
                    }
                    this.visitor.onElementClose(element, false);
                }
            } else if (child.type === 'ProcessingInstruction') {
                this.visitor.onProcessingInstruction(child as XmlParserProcessingInstructionNode, false);
            } else {
                this.visitor.onContent(child as XmlParserContentNode, false);
            }
        }
    }

    private match(pattern: RegExp): RegExpExecArray | undefined {
        pattern.lastIndex = this.position;
        const m = pattern.exec(this.input);
        if (m) {
            this.position += m[0].length;
            return m;
        }
    }

    private skipWhitespace(): void {
        const m = this.match(WHITESPACE);
        if (!m) {
            return;
        }
    }

    private eos(): boolean {
        return this.position === this.input.length;
    }

    private is(prefix: string): boolean {
        return this.input.startsWith(prefix, this.position);
    }
}
