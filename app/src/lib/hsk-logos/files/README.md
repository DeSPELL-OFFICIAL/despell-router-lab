# Logos

Logos belong to their owners and name the token, network or source; no endorsement implied.

The files are the bytes as downloaded, unchanged and not recolored or stretched. On the screen each is shown as a circle, and only `weth.png` is enlarged (1.32 times, in its own proportions) to leave out the empty space around its mark; a mark's colors and proportions are never changed. The app holds them as data URIs (`../logo-data.ts`), so these logos load from nowhere. (The /cmc page also draws each wrapper's own token logo, which the browser loads from CoinMarketCap's image host; see `cmc/README.md`.) A logo is shown only for a checked value (`../logos.ts`): a token by its chain id and address, a network by its chain id, a source by its exact id. The /cmc page picks its network logos the same way, by chain id (`../../cmc-logos.ts`). HSP and OpenOcean have no logo here and are written as text.

| File | What it names | Source | License | From (pinned commit) | sha256 |
| --- | --- | --- | --- | --- | --- |
| `usdc.svg` | USDC token | web3icons | MIT | https://raw.githubusercontent.com/0xa3k5/web3icons/fa69d7cacf4c819f988523b3190c255c422acbb5/raw-svgs/tokens/background/USDC.svg | `62f9e9478f5048632bbe05ce7bf12231b1062681da82aa5b5291b060412a193f` |
| `weth.png` | WETH token (Base address 0x4200…0006) | Trust Wallet assets | MIT | https://raw.githubusercontent.com/trustwallet/assets/56b1788d1a147fde5b51ee5e96ccfffe62d8692e/blockchains/base/assets/0x4200000000000000000000000000000000000006/logo.png | `228ddcb906c830630fd41ffc9774a595614ba2b5bb955577fc5bd7cccb85271a` | <!-- secret-scan: allow -->
| `base.svg` | Base network | LI.FI types | Apache-2.0 | https://raw.githubusercontent.com/lifinance/types/43867ad36e03714cbdd1d07f8a0c5240a31832a9/src/assets/icons/chains/base.svg | `de343bd68771b13591b632ccb006bd6a69aa2032c1a573ce9a091c1c67c859d3` |
| `ethereum.svg` | Ethereum network (used for Ethereum Sepolia) | LI.FI types | Apache-2.0 | https://raw.githubusercontent.com/lifinance/types/43867ad36e03714cbdd1d07f8a0c5240a31832a9/src/assets/icons/chains/ethereum.svg | `bd61892db3cff958d30764558b28cc0e77bc2bdfbcf38402505188f5c4fa8b73` |
| `hashkey.svg` | HashKey Chain network | web3icons | MIT | https://raw.githubusercontent.com/0xa3k5/web3icons/fa69d7cacf4c819f988523b3190c255c422acbb5/raw-svgs/networks/background/hashkey.svg | `abe06a02f7b03c86bf743100b435c7270cc2413958c1689d54dbaf3a13cfefde` | <!-- secret-scan: allow -->
| `lifi.svg` | LI.FI | LI.FI types | Apache-2.0 | https://raw.githubusercontent.com/lifinance/types/43867ad36e03714cbdd1d07f8a0c5240a31832a9/src/assets/icons/bridges/lifi.svg | `11fd39eba94bd4534c53ffec6fc131ffec9924e7933f63da1aea882b3ee36fea` |
| `kyberswap.svg` | KyberSwap | LI.FI types | Apache-2.0 | https://raw.githubusercontent.com/lifinance/types/43867ad36e03714cbdd1d07f8a0c5240a31832a9/src/assets/icons/exchanges/kyberswap.svg | `d014bf4781c9ad334c291fb171e45b9533aa8ad3d9f68994791ec06b3e1ce223` |
| `uniswap.svg` | Uniswap | LI.FI types | Apache-2.0 | https://raw.githubusercontent.com/lifinance/types/43867ad36e03714cbdd1d07f8a0c5240a31832a9/src/assets/icons/exchanges/uniswap.svg | `6052740b1769acb1f0d4e36889372ac8aca7860befb415113fc401f9ad7677b9` |
| `bsc.svg` | BNB Smart Chain network | LI.FI types | Apache-2.0 | https://raw.githubusercontent.com/lifinance/types/43867ad36e03714cbdd1d07f8a0c5240a31832a9/src/assets/icons/chains/bsc.svg | `8a253298c617d2273b126157275c6f8d9207cd9c09f6d4b50ee97e05ce9aef8f` |
| `arbitrum.svg` | Arbitrum network | LI.FI types | Apache-2.0 | https://raw.githubusercontent.com/lifinance/types/43867ad36e03714cbdd1d07f8a0c5240a31832a9/src/assets/icons/chains/arbitrum.svg | `35cebc7f281a5f6882ef28a32d4343d67eb42a757f814f75098c9e3f26806cc7` |
| `polygon.svg` | Polygon network | LI.FI types | Apache-2.0 | https://raw.githubusercontent.com/lifinance/types/43867ad36e03714cbdd1d07f8a0c5240a31832a9/src/assets/icons/chains/polygon.svg | `342be777ec4567ce262804391ce6e8ba387b1ddbe158bcb2557cc5e23d4de247` |
| `optimism.svg` | Optimism network | LI.FI types | Apache-2.0 | https://raw.githubusercontent.com/lifinance/types/43867ad36e03714cbdd1d07f8a0c5240a31832a9/src/assets/icons/chains/optimism.svg | `31521544221c055c7c80136bd47367560724b0f411bd5066a22f34a685c949b2` |
| `avalanche.svg` | Avalanche C-Chain network | LI.FI types | Apache-2.0 | https://raw.githubusercontent.com/lifinance/types/43867ad36e03714cbdd1d07f8a0c5240a31832a9/src/assets/icons/chains/avalanche.svg | `8da7dbe3aa9e897ee6d0dace01b27e24304c930403786fab414c887a02eeecaa` |
| `ink.svg` | Ink network | LI.FI types | Apache-2.0 | https://raw.githubusercontent.com/lifinance/types/43867ad36e03714cbdd1d07f8a0c5240a31832a9/src/assets/icons/chains/ink.svg | `76898117420fa7e392a274891a60c9b37571e9d63207428db7a3cf6c34da3b72` |
| `xlayer.svg` | X Layer network | LI.FI types | Apache-2.0 | https://raw.githubusercontent.com/lifinance/types/43867ad36e03714cbdd1d07f8a0c5240a31832a9/src/assets/icons/chains/xlayer.svg | `1cce9d06730bd7ee98a2705718fc219b141d765f203bdab1905c48312b1bf6f0` |
| `hyperevm.svg` | HyperEVM network | LI.FI types | Apache-2.0 | https://raw.githubusercontent.com/lifinance/types/43867ad36e03714cbdd1d07f8a0c5240a31832a9/src/assets/icons/chains/hyperevm.svg | `8724be0d4c4020a0b9266765e27c2e96570d263bc97ed23f3c921ce24b8b2625` |

The projects the files come from: [0xa3k5/web3icons](https://github.com/0xa3k5/web3icons) (MIT), [trustwallet/assets](https://github.com/trustwallet/assets) (MIT) and [lifinance/types](https://github.com/lifinance/types) (Apache-2.0). Read on 2026-12-01; the eight network logos after `uniswap.svg` on 2026-12-03, from the same pinned commit. The license covers the picture files; the marks themselves are their owners'.

## Licenses

### web3icons (usdc.svg, hashkey.svg)

```
MIT License

Copyright (c) 2024 0xa3k5

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Trust Wallet assets (weth.png)

```
MIT License

Copyright (c) 2019-2023 Trust Wallet

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### LI.FI types (base.svg, ethereum.svg, lifi.svg, kyberswap.svg, uniswap.svg, bsc.svg, arbitrum.svg, polygon.svg, optimism.svg, avalanche.svg, ink.svg, xlayer.svg, hyperevm.svg)

```
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright [yyyy] [name of copyright owner]

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
```
