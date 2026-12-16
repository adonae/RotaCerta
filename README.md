# RotaCerta

Sistema de entregas para loja e motoboy, com rota otimizada, link individual para cada cliente e mapa ao vivo durante a entrega.

## Como funciona

1. A loja entra no painel com usuário e senha e cria a rota do dia, já com o motoboy do dia escolhido. Cadastre os motoboys (nome, WhatsApp e dias da semana) em **Preferências → Motoboys** e os funcionários do painel em **Preferências → Funcionários**.
2. Cadastra os pedidos (nome, telefone, CEP, endereço e referência).
3. Toda rota já nasce com as duas filiais (Loja Bancários e Loja Manaíra) como paradas fixas.
4. O sistema busca os endereços no mapa e calcula a melhor ordem de entrega partindo do ponto de retirada, incluindo as filiais junto com as entregas.
5. A loja envia **um link para o motoboy** e **um link para cada cliente**.
6. O motoboy vê as paradas numeradas e usa **Em rota** e **Entregue** nas entregas; nas filiais, usa **Concluir parada**.
7. Ao tocar em **Entregue**, ele precisa tirar uma foto do local da entrega. A loja pode ver a foto no painel; ela é apagada automaticamente após **3 dias**.
8. Quando o motoboy toca em **Em rota**, o cliente vê o mapa ao vivo. Em **Entregue**, o cliente vê a confirmação com o horário.

Não há controle financeiro nem valores de pedido.

## Estrutura

```
public/                 interface publicada
  index.html            página inicial
  painel.html           painel da loja e dos funcionários (usuário e senha)
  rota.html             rota do motoboy (link com token)
  acompanhar.html       acompanhamento do cliente (link com token)
  robots.txt            bloqueia indexação das páginas privadas
  assets/app.css        design system
  assets/common.js      utilitários compartilhados
  assets/geo.js         geocodificação, CEP e coordenadas
  assets/painel.js
  assets/rota.js
  assets/acompanhar.js
src/
  worker.js             API do Cloudflare Worker
  lib.js                banco, tokens, senha, geografia e OSRM
  branches.js           paradas fixas das filiais
test/
  lib.test.js           testes das funções puras do Worker
migrations/
  0001_init.sql         schema do banco D1
  0002_order_cep.sql    coluna de CEP nos pedidos
  0003_delivery_photo.sql  referência da foto de entrega
  0004_route_branches.sql  paradas fixas das filiais
  0005_order_code_unique.sql  código único por rota
  0006_order_external_id.sql  id externo vindo da integração
  0007_drop_events.sql    remove a tabela de eventos
  0008_users.sql          usuários do painel (admin e funcionários)
wrangler.jsonc          configuração do Worker + D1 + KV + assets
```

## Rodar localmente

Requisitos: Node.js 20+.

```bash
npm install
npx wrangler d1 migrations apply DB --local
npm run dev
```

Abra `http://localhost:8787/painel`.

A senha local inicial está em `.dev.vars` (`ADMIN_PASSWORD=rotacerta`) e o usuário é **admin**. Na primeira entrada, ela é convertida em hash e salva no D1 local. Enquanto a senha não for alterada dentro do painel, aparece um aviso de **senha inicial em uso**. Altere em **Configurações**.

### Testes automatizados (opcional)

Testes unitários das funções puras do Worker (sem servidor):

```bash
npm test
```

Teste de ponta a ponta, com o servidor local rodando em outro terminal:

```bash
npm run test:e2e
```

O teste usa o Chrome instalado na máquina (defina `CHROME_PATH` se necessário), percorre painel, rota e acompanhamento do cliente, e salva as capturas de tela na pasta temporária do sistema (`SHOTS_DIR` para escolher outra pasta). Ele cria e exclui a própria rota de teste.

Se precisar zerar o banco local:

```bash
# Windows PowerShell
Remove-Item -Recurse -Force .wrangler\state\v3\d1
npx wrangler d1 migrations apply DB --local
```

Também é possível usar o atalho `start.bat` no Windows.

## Publicar na Cloudflare (grátis)

1. Crie uma conta em <https://dash.cloudflare.com>.
2. No terminal:

```bash
npx wrangler login
```

3. Crie o banco D1:

```bash
npx wrangler d1 create rotacerta
```

4. Confira o `database_id` em `wrangler.jsonc`. O projeto já usa o banco de produção; em uma instalação nova, substitua pelo ID retornado no passo anterior.
5. Confira o namespace KV das fotos de entrega em `wrangler.jsonc` (o ID atual já está configurado). Em uma instalação nova, crie um:

```bash
npx wrangler kv namespace create PHOTOS
```

Copie o `id` retornado para o bloco `kv_namespaces` de `wrangler.jsonc`.

6. Aplique o schema no banco remoto:

```bash
npx wrangler d1 migrations apply DB --remote
```

7. Defina a senha inicial do painel como segredo:

```bash
npx wrangler secret put ADMIN_PASSWORD
```

8. Publique:

```bash
npm run deploy
```

9. Acesse `https://rotacerta.SEU-SUBDOMINIO.workers.dev/painel`, entre com o usuário **admin** e a senha definida, e troque a senha em **Configurações**. Depois crie os funcionários em **Configurações → Funcionários**.

> O endereço `workers.dev` é fixo e HTTPS. Para usar domínio próprio, configure uma rota/custom domain no painel da Cloudflare.

### Depois de publicar

- Painel: `/painel`
- Rota do motoboy: `/rota?t=TOKEN` (gerado no painel)
- Acompanhamento do cliente: `/acompanhar?t=TOKEN` (gerado no painel)
- Os links são montados automaticamente com o endereço do site.

## Mapas e endereços

- **Nominatim/OpenStreetMap** geocodifica os endereços no navegador da loja, com intervalo entre requisições para respeitar o uso gratuito.
- Se o endereço completo não existir no mapa (rua com nome diferente, por exemplo), o sistema tenta o **CEP** no Nominatim e, se ainda falhar, usa a **AwesomeAPI CEP**. O pedido fica marcado como **Aproximada (CEP)** para conferência do pino.
- **ViaCEP** (com fallback para **BrasilAPI**) preenche rua, bairro e cidade a partir do CEP digitado no pedido. Basta informar o número para completar o endereço.
- **OSRM** calcula a ordem por ruas no Worker. Se o serviço falhar, o sistema usa uma estimativa por distância e avisa no painel.
- O **Leaflet 1.9.4** é servido localmente em `public/assets/vendor/leaflet` (com os ícones), sem CDN. A CSP não permite scripts de terceiros.
- Alguns números de casa não existem no OpenStreetMap. Nesse caso, use **Ajustar no mapa** no pedido para posicionar o pino manualmente.
- A rota sempre começa no endereço de retirada configurado (padrão: Avenida Tabajaras, 848, João Pessoa/PB).

## Fotos das entregas

- Ao concluir uma entrega, o motoboy precisa bater uma foto do local. A foto é comprimida no celular antes do envio (máximo ~1440 px, JPEG).
- A loja vê a foto pelo ícone de câmera na parada entregue do painel.
- As imagens ficam no **Cloudflare KV** (`PHOTOS`) e expiram automaticamente em **3 dias** (`expirationTtl`). O banco D1 guarda apenas a referência da foto.
- Desfazer uma entrega apaga a foto correspondente. Ao excluir a rota inteira, as fotos restantes saem pela expiração automática do KV (em até 3 dias).
- O link do cliente não mostra a foto; ela é visível apenas no painel da loja.

## Filiais na rota

Toda rota inclui automaticamente duas paradas fixas, além do ponto de retirada:

| Código | Filial | Endereço |
| --- | --- | --- |
| `F-BAN` | Loja Bancários | Rua João Rodrigues Alves, Praça da Paz, 253 - Sl 03 - Jardim São Paulo, João Pessoa - PB, 58051-022 |
| `F-MAN` | Loja Manaíra | Ed. Business Center - Av. Gov. Flávio Ribeiro Coutinho, 205 - Sl 105 - Manaíra, João Pessoa - PB, 58037-000 |

- As filiais entram na mesma otimização das entregas e recebem uma posição na sequência da rota.
- No painel e no link do motoboy, elas aparecem como **Filial**, com o botão **Concluir parada**.
- A conclusão de uma filial **não exige foto** e não interfere na entrega que estiver “Em rota”.
- Filiais não geram link de cliente, não têm WhatsApp e não podem ser editadas ou excluídas.
- Rotas criadas antes desta versão recebem as duas filiais automaticamente pela migração `0004_route_branches.sql`.

## Integração com o sistema da loja

Quando o pedido é gerado no sistema da loja, uma chamada HTTP cria o pedido na rota do dia (e cria a rota se ainda não existir).

1. No painel, entre como administrador e abra **Preferências → Integração**. Gere a chave, copie o endpoint e o exemplo de chamada.

   A chave gerada pelo painel fica salva no banco e tem prioridade. Se preferir definir pelo terminal, use o segredo `INTEGRATION_KEY` (o painel mostra que a chave existe, mas não a exibe):

   ```bash
   npx wrangler secret put INTEGRATION_KEY
   ```

2. Configure o sistema da loja para chamar:

   ```http
   POST https://SEU-DOMINIO/api/integrations/orders
   X-Api-Key: <INTEGRATION_KEY>
   Content-Type: application/json

   {
     "externalId": "1234",
     "customer": "Nome do cliente",
     "phone": "83999990000",
     "address": "Rua, número, bairro, cidade - PB",
     "cep": "58000-000",
     "reference": "",
     "notes": ""
   }
   ```

- `externalId` é obrigatório e é a chave de idempotência: repetir a chamada com o mesmo valor devolve o pedido existente (`duplicates: 1`) em vez de duplicar.
- Aceita um objeto ou `{ "orders": [ ... ] }` (até 60).
- Gerar uma nova chave invalida a anterior; atualize o sistema da loja logo em seguida.
- O pedido entra como pendente e sem coordenadas; o painel geocodifica ao abrir, como já faz com pedidos manuais.
- Não bloqueia uma entrega em andamento: o pedido novo é inserido e a sequência atual é preservada.
- Resposta: `{ "ok": true, "routeId": "...", "created": 1, "duplicates": 0 }`.
- Rode a migração `0006_order_external_id.sql` antes de usar (`npm run db:migrate` ou `db:migrate:remote`).

## Regras do sistema

- Cada rota tem um token aleatório para o motoboy e cada pedido tem um token aleatório para o cliente.
- O painel usa usuário e senha com hash PBKDF2 e sessões de 30 dias. Vale **uma sessão por vez por usuário**: entrar de novo encerra as sessões anteriores daquele usuário.
- Só o administrador gerencia usuários. Funcionários usam o mesmo painel, com todas as funções de rota, mas não veem a seção **Funcionários** e recebem **403** nas rotas de usuários.
- A senha exige no mínimo 6 caracteres, com ao menos uma letra minúscula, uma maiúscula e um caractere especial.
- O servidor permite **uma entrega “Em rota” por vez**; a segunda tentativa retorna erro e a interface orienta a finalizar a atual. A transição é condicional no banco, então dois cliques simultâneos não abrem duas entregas.
- Pedidos **em rota** ou **entregues** não podem ser editados nem excluídos, e a rota não pode ser excluída enquanto houver entrega ativa.
- Adicionar, editar ou excluir pedidos invalida o plano: a sequência e a otimização são limpas e o painel pede um novo cálculo.
- Durante uma entrega ativa, os botões de adicionar, otimizar e excluir rota ficam bloqueados no painel.
- As duas paradas das filiais são fixas em toda rota, participam da otimização e não precisam de foto ao serem concluídas.
- A conclusão exige foto apenas para entregas de clientes; filiais usam **Concluir parada**.
- O mapa do cliente só recebe a posição do entregador enquanto o pedido dele está em rota.
- O formulário de novo pedido **não fecha ao clicar fora** e guarda um rascunho no navegador até o pedido ser adicionado ou o botão **Cancelar** ser usado.
- A posição do motoboy é enviada a cada ~8 segundos enquanto houver entrega ativa e a página estiver aberta.
- A conclusão da entrega exige foto e o servidor recusa a requisição sem ela.
- As fotos de entrega expiram em 3 dias no KV; referências antigas deixam de aparecer no painel.
- O sistema usa *polling*: o cliente atualiza a cada 4 segundos em rota e a cada 60 segundos depois de entregue (para refletir um eventual desfazer); o painel, a cada 10 segundos.
- Excluir um pedido é a única forma de cancelamento; não existe status `canceled`.
- O código do pedido é único dentro da rota. Se dois cadastros simultâneos disputarem o mesmo número, o segundo recebe `409 duplicate_code` e a interface pede para tentar de novo.

## Segurança e privacidade

- Nunca compartilhe o link do motoboy com clientes: ele mostra todas as paradas.
- O link do cliente mostra apenas o próprio pedido, o nome do entregador e a posição durante a entrega.
- Defina `ADMIN_PASSWORD` antes do primeiro login e troque a senha inicial antes de usar em produção. Sem hash no banco e sem o segredo, o login responde **503** em vez de usar uma senha padrão.
- Para recuperar o acesso caso esqueça a senha do **admin**:
  - redefina `ADMIN_PASSWORD` com `npx wrangler secret put ADMIN_PASSWORD`;
  - apague o admin e o hash antigo, para que o segredo volte a valer:
    ```bash
    npx wrangler d1 execute DB --remote --command "DELETE FROM users WHERE username='admin'"
    npx wrangler d1 execute DB --remote --command "UPDATE settings SET value='' WHERE key='password_hash'"
    npx wrangler d1 execute DB --remote --command "UPDATE settings SET value='1' WHERE key='password_is_default'"
    ```
  - no próximo login, o admin é recriado com a senha do segredo. Se o segredo não estiver definido, o login continua retornando 503.
- Funcionários que esqueceram a senha são recriados pelo administrador (não há tela de redefinição): exclua o usuário e cadastre de novo.

## Limites do plano gratuito

Cloudflare Workers Free e D1 Free são suficientes para uma loja com dezenas de pedidos por dia. Os limites de CPU e de requisições gratuitas podem ser consultados em <https://developers.cloudflare.com/workers/platform/limits/>.

## Versão 1

A versão anterior, que funcionava só com `localStorage` (sem servidor), foi removida do repositório. Ela guardava dados no navegador e não é mais publicada.
