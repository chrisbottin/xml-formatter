import xmlFormat, {XMLFormatterMinifyOptions, XMLFormatterOptions} from '../src/index';
import {XmlParserElementNode, XmlParserTextNode} from 'xml-parser-xo';
import {assert} from 'chai';
import {globSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import path from 'path';
import fs from 'fs';

describe('XML formatter', function () {

    async function assertFormatError(src: string, formatterOptions: XMLFormatterOptions = {}) {
        for (const file of globSync(src)) {
            it('Assert: ' + file, function() {
                const fileContents = fs.readFileSync(file).toString('utf8');
                const relativeFilePath = path.relative(process.cwd(), file);
                try {
                    const formattedContents = xmlFormat(fileContents, formatterOptions);
                    if (formatterOptions.throwOnFailure === false) {
                        assert.equal(formattedContents, fileContents, 'Formatted Content for ' + relativeFilePath);
                    } else {
                        assert.fail('Should fail');
                    }
                } catch (err: unknown) {
                    if (formatterOptions.throwOnFailure === false) {
                        assert.fail('Should not fail');
                    } else {
                        assert.equal((err instanceof Error) ? err.message: err, 'Failed to parse XML');
                    }
                }
            });
        }
    }

    async function assertFormat(src: string, formatterOptions: XMLFormatterOptions = {}) {
        for (const file of globSync(src)) {
            const outputFile = file.replace('-input', '-output');

            it('Assert: ' +  outputFile, function() {
                const fileContents = fs.readFileSync(file).toString('utf8').trimEnd();
                const formattedContents = xmlFormat(fileContents, formatterOptions);
                const formattedContents2 = xmlFormat(formattedContents, formatterOptions);
                let expectedContents = fs.readFileSync(outputFile).toString('utf8').trimEnd();
                const lineSeparator = formatterOptions.lineSeparator ?? '\r\n';
                const relativeFilePath = path.relative(process.cwd(), file);

                if (lineSeparator) {
                    expectedContents = expectedContents.replace(/\r/g, '').replace(/\n/g, lineSeparator);
                }

                assert.equal(formattedContents, expectedContents, 'Formatted Content for ' + relativeFilePath);
                assert.equal(formattedContents2, expectedContents, 'Idempotence test for ' + relativeFilePath);
            });
        }
    }

    async function assertMinifyFormat(src: string, formatterOptions: XMLFormatterMinifyOptions = {}) {
        for (const file of globSync(src)) {
            const outputFile = file.replace('-input', '-output');

            it('Assert: ' +  outputFile, function() {
                const fileContents = fs.readFileSync(file).toString('utf8').trimEnd();
                const formattedContents = xmlFormat.minify(fileContents, formatterOptions);
                const formattedContents2 = xmlFormat.minify(formattedContents, formatterOptions);
                const expectedContents = fs.readFileSync(outputFile).toString('utf8').trimEnd();
                const relativeFilePath = path.relative(process.cwd(), file);

                assert.equal(formattedContents, expectedContents, 'Formatted Content for ' + relativeFilePath);
                assert.equal(formattedContents2, expectedContents, 'Idempotence test for ' + relativeFilePath);
            });
        }
    }

    context('should format XML with comments', function() {
        return assertFormat('test/data1/xml*-input.xml');
    });

    context('should format XML without comments', function() {
        return assertFormat('test/data2/xml*-input.xml', {filter: (node) => node.type !== 'Comment'});
    });

    context('should format XML without indenting text content when option is enabled:', function() {
        return assertFormat('test/data3/xml*-input.xml', {collapseContent: true});
    });

    context('should format XML with various node types', function() {
        return assertFormat('test/data4/xml*-input.xml');
    });

    context('should format XML with the custom line separator', function() {
        return assertFormat('test/data5/xml*-input.xml', {lineSeparator: '\n'});
    });

    context('should format XML that already contains line breaks', function() {
        return assertFormat('test/data6/xml*-input.xml');
    });

    context('should format XML adding a whitespace before self closing tag', function() {
        return assertFormat('test/data7/xml*-input.xml', {whiteSpaceAtEndOfSelfclosingTag: true});
    });

    context('should escape a double quote in an attribute value', function() {
        return assertFormat('test/data8/xml*-input.xml');
    });

    context('should handle XML minification with collapseContent', function() {
        return assertMinifyFormat('test/data9/xml*-input.xml', {collapseContent: true});
    });

    context('should handle XML minification without collapseContent (default)', function() {
        return assertMinifyFormat('test/data11/xml*-input.xml');
    });

    context('should fail when parsing invalid XML', function() {
        return assertFormatError('test/data10/xml*-input.xml');
    });

    context('should fail silently when parsing invalid XML with throwOnFailure=false', function() {
        return assertFormatError('test/data10/xml*-input.xml', {throwOnFailure: false});
    });

    context('should format XML with spaces between tags when collapseContent=true', function() {
        return assertFormat('test/data12/xml*-input.xml', {collapseContent: true});
    });

    context('should format XML with spaces between tags when collapseContent=false', function() {
        return assertFormat('test/data13/xml*-input.xml', {collapseContent: false});
    });

    context('should ignore formatting on specified elements', function() {
        return assertFormat('test/data14/xml*-input.xml', {
            collapseContent: true,
            ignoredPaths: ['/html/head/script', 'pre']
        });
    });

    context('should not add whitespace to ignored element content', function() {
        it('keeps inline content of an ignored path untouched', function() {
            const output = xmlFormat('<a><pre>x</pre><c/></a>', {ignoredPaths: ['pre'], lineSeparator: '\n'});
            assert.strictEqual(output, '<a>\n    <pre>x</pre>\n    <c/>\n</a>');
        });

        it('keeps trailing spaces of an ignored path untouched', function() {
            const output = xmlFormat('<a><pre>x  </pre></a>', {ignoredPaths: ['pre'], lineSeparator: '\n'});
            assert.strictEqual(output, '<a>\n    <pre>x  </pre>\n</a>');
        });

        it('re-indents ignored content using raw line breaks with a custom lineSeparator', function() {
            const output = xmlFormat('<r><p>a\n</p></r>', {
                ignoredPaths: ['p'],
                lineSeparator: '\r',
                indentation: ' '
            });
            assert.strictEqual(output, '<r>\r <p>a\r </p>\r</r>');
        });

        it('trims trailing spaces of ignored content with a custom lineSeparator', function() {
            const output = xmlFormat('<p>\n </p>', {
                ignoredPaths: ['p'],
                lineSeparator: 'X',
                indentation: ''
            });
            assert.strictEqual(output, '<p>X</p>');
        });
    });

    context('should collapse empty tags when forceSelfClosingEmptyTag=true', function () {
        return assertFormat('test/data15/xml*-input.xml', { forceSelfClosingEmptyTag: true });
    });
    
    context('should not remove space with style before differently stylised word when prettifying xml', function () {
        return assertFormat('test/data16/xml*-input.xml', { collapseContent: true });
    });

    context('use single quote attribute delimiter', function () {
        return assertFormat('test/data17/xml-single*-input.xml', { attributeQuotes: 'single' });
    });

    context('use double quote attribute delimiter', function () {
        return assertFormat('test/data17/xml-double*-input.xml', { attributeQuotes: 'double' });
    });

    context('should preserve filter node mutations and injected children', function () {
        it('preserves mutations with collapseContent enabled', function () {
            const output = xmlFormat('<r><x a="1">one</x></r>', {
                collapseContent: true,
                lineSeparator: '\n',
                filter: (node) => {
                    const element = node as XmlParserElementNode;
                    if (node.type === 'Element' && element.name === 'x') {
                        element.name = 'y';
                        element.attributes['b'] = '2';
                        delete element.attributes['a'];
                    } else if (node.type === 'Text') {
                        (node as XmlParserTextNode).content = 'two';
                    }
                    return true;
                }
            });
            assert.strictEqual(output, '<r>\n    <y b="2">two</y>\n</r>');
        });

        it('formats children injected by the filter', function () {
            const options: XMLFormatterOptions = {
                collapseContent: true,
                lineSeparator: '\n',
                filter: (node) => {
                    const element = node as XmlParserElementNode;
                    if (node.type === 'Element' && element.name === 'x') {
                        element.children!.push({type: 'Text', content: 'A'});
                    }
                    return true;
                }
            };
            assert.strictEqual(xmlFormat('<r><x></x></r>', options), '<r>\n    <x>A</x>\n</r>');
            assert.strictEqual(
                xmlFormat('<r><x></x></r>', {...options, collapseContent: false}),
                '<r>\n    <x>\n        A\n    </x>\n</r>'
            );
        });
    });

    context('should format large XML without excessive memory usage', function () {
        const script = [
            'const xmlFormat = require(\'./src/index.ts\');',
            'const count = 200000;',
            'const xml = \'<root>\' + \'<item id="1">value</item>\'.repeat(count) + \'</root>\';',
            'const formatted = xmlFormat(xml, {throwOnFailure: false, collapseContent: COLLAPSE});',
            'if (formatted === xml) throw new Error(\'expected formatted output\');',
            'if (!formatted.startsWith(\'<root>\\r\\n\')) throw new Error(\'unexpected output start\');',
            'if (!formatted.endsWith(\'</root>\') || formatted.length <= xml.length) throw new Error(\'unexpected output length\');'
        ];

        function assertLargeFormatFitsInMemory(collapseContent: boolean) {
            const result = spawnSync(process.execPath, [
                '--max-old-space-size=128',
                '-r',
                'ts-node/register/transpile-only',
                '-e',
                script.join('\n').replace('COLLAPSE', String(collapseContent))
            ], {
                encoding: 'utf8',
                timeout: 30000,
                maxBuffer: 1024 * 1024
            });
            assert.equal(result.status, 0, result.stderr || (result.error ? result.error.message : 'child process failed'));
        }

        it('formats a multi-megabyte document within a constrained heap', function () {
            this.timeout(30000);
            assertLargeFormatFitsInMemory(false);
        });

        it('formats a multi-megabyte document with collapseContent within a constrained heap', function () {
            this.timeout(30000);
            assertLargeFormatFitsInMemory(true);
        });
    });
});
