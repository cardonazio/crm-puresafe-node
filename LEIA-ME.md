# CRM PureSafe: instalação em servidor próprio

Este pacote traz o CRM completo para rodar no servidor da PureSafe, fora do Claude:
funil de vendas, ficha das marcas com produtos, relatório do vendedor com PDF,
acesso master (financeiro, boletos, comissões e cadastro de vendedores), login por
e-mail e senha, e os dados atuais do CRM já incluídos.

## O que vem no pacote

| Arquivo | Para que serve |
|---|---|
| `server.js` | O servidor: login, base de dados, regras de acesso e páginas. |
| `package.json` | Informações para iniciar com `npm start`. |
| `public/index.html` | O CRM (a mesma página usada no Claude). |
| `public/runtime.js` | Liga o CRM a este servidor (base de dados, login e download do PDF). |
| `public/login.html` | Tela de login com e-mail e senha. |
| `public/configurar.html` | Primeiro acesso: cria o login do dono. Aparece uma única vez. |
| `public/usuarios.html` | Logins e senhas da equipe (só o dono acessa). |
| `public/logo.png`, `public/marca.png` | Logotipo e marca d'água do manual da marca. |
| `dados/dados-iniciais.json` | Os dados atuais do CRM: as 5 marcas, a configuração da equipe e o seu cadastro. |

## Requisitos

- **Node.js 18 ou mais novo.** Não precisa instalar nenhuma biblioteca: não há `npm install`.
- Um servidor com acesso à internet (o CRM carrega as fontes do Google e a biblioteca de PDF de um CDN público).
- Um domínio com **HTTPS** (recomendado: Nginx, Caddy ou o painel da sua hospedagem na frente do Node).

## Instalação passo a passo

1. Envie a pasta `crm-puresafe` para o servidor.
2. Entre na pasta e inicie:
   ```
   cd crm-puresafe
   PORT=8080 node server.js
   ```
   Deve aparecer: `CRM PureSafe rodando em http://localhost:8080`.
3. Abra o endereço no navegador. Na primeira vez aparece a tela **Primeiro acesso**:
   crie o seu login de dono (nome, e-mail e senha com pelo menos 8 caracteres).
   Esse login fica ligado ao seu cadastro atual, então as marcas e o histórico continuam seus.
4. No CRM, abra **Acesso master → Logins e senhas** e crie o login de cada vendedor
   (nome, e-mail, senha inicial). Passe o e-mail e a senha para a pessoa.
5. Ainda no **Acesso master**, em **Vendedores**, cadastre cada vendedor (PIX, meta, contato)
   e, no campo **Conta**, busque e vincule o login que você criou. A partir daí ele entra
   com o próprio e-mail e vê só os próprios negócios e comissões.

## Deixar sempre ligado

Use um gerenciador de processos para o CRM reiniciar sozinho se o servidor reiniciar.

Com **PM2**:
```
npm install -g pm2
cd crm-puresafe
PORT=8080 HTTPS=1 pm2 start server.js --name crm-puresafe
pm2 save && pm2 startup
```

Com **systemd** (`/etc/systemd/system/crm-puresafe.service`):
```
[Unit]
Description=CRM PureSafe
After=network.target

[Service]
WorkingDirectory=/caminho/para/crm-puresafe
ExecStart=/usr/bin/node server.js
Environment=PORT=8080
Environment=HTTPS=1
Restart=always
User=www-data

[Install]
WantedBy=multi-user.target
```
Depois: `sudo systemctl enable --now crm-puresafe`.

## HTTPS (obrigatório em produção)

Coloque o Node atrás de um proxy com certificado e defina `HTTPS=1` para o cookie de login
ser marcado como seguro. Exemplo de Nginx:
```
server {
  server_name crm.puresafe.com.br;
  location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
  }
}
```
O certificado pode ser emitido de graça com `certbot --nginx`.

## Dados e cópias de segurança

- Todos os dados ficam em `dados/banco.json`. Ele é criado na primeira execução a partir de `dados/dados-iniciais.json`.
- O servidor guarda **uma cópia por dia** em `dados/backups/` e mantém os últimos 60 dias.
- Recomendado: copiar a pasta `dados/` para outro lugar (outro servidor ou nuvem) toda semana.
- **Nunca** apague `dados/banco.json`: ele tem as marcas, os pagamentos e os logins.
- Para restaurar uma cópia: pare o servidor, troque `dados/banco.json` pela cópia desejada e inicie de novo.

## Atualizar o CRM no futuro

Substitua os arquivos da pasta `public/` e o `server.js`. **Não substitua a pasta `dados/`.**
Reinicie o servidor (`pm2 restart crm-puresafe` ou `sudo systemctl restart crm-puresafe`).

## Quem pode fazer o quê

| | Dono | Vendedor |
|---|---|---|
| Funil, fichas e produtos das marcas | Todas | As próprias e as sem responsável |
| Mover marca de outro vendedor | Sim | Não |
| Excluir marcas, distribuir leads | Sim | Não |
| Acesso master (financeiro, boletos, “Pago”) | Sim | Não vê |
| Cadastrar vendedores, metas, logins e senhas | Sim | Não vê |
| Relatório de vendas e comissões | De todos | Só o próprio |

Essas regras valem no servidor, e não só na tela: um vendedor não consegue alterar pagamentos,
metas ou a equipe nem mexendo no código da página.

## Segurança já incluída

- Senhas guardadas com scrypt (nunca em texto).
- Sessão por cookie protegido (HttpOnly, SameSite) com validade de 30 dias.
- Bloqueio de 15 minutos após 10 tentativas de login erradas.
- Desativar um login encerra na hora as sessões abertas da pessoa.
- O CRM sempre precisa ter pelo menos um dono ativo.

## Regras de negócio (as mesmas do CRM no Claude)

- A **adesão** (primeira mensalidade) é paga no fechamento: quando a marca vai para “Fechou”,
  ela é registrada como paga e a comissão aparece na hora para o vendedor.
- Os boletos começam no mês seguinte. No **Acesso master**, o botão **“Pago”** libera o valor
  pago e a comissão daquele mês no acesso do vendedor.
- A comissão é de **10% de cada boleto pago**, calculada ao centavo (meio centavo arredondado para cima).
- Quem cadastra uma marca, ou muda a etapa de uma marca sem responsável, fica vinculado a ela automaticamente.

## Observação sobre a foto de perfil

A foto de perfil enviada no Claude não vem neste pacote. Cada pessoa pode enviar a sua de novo
pelo próprio CRM (no relatório, botão “Adicionar foto”).
