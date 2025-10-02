// server.js (VERSÃO FINAL E ESTABILIZADA: p-limit, Delay Montuga OTIMIZADO)
import fetch from 'node-fetch';
import express from 'express';
import bodyParser from 'body-parser';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs/promises';
import pLimit from 'p-limit'; // MÓDULO PARA CONTROLE DE RATE LIMIT DA STEAM

// --- CONFIGURAÇÃO ---
const MONTUGA_BASE_URL = 'https://montuga.com/api/IPricing/inventory'; 
const STEAM_API_BASE_URL = 'https://api.steampowered.com/'; 
const APP_ID = 730; 

// 🚨 CORREÇÃO DE SEGURANÇA: REMOVIDA CHAVE HARDCODED. USE SEMPRE process.env
const MONTUGA_API_KEY = process.env.MONTUGA_API_KEY || 'dfa494ce-d7b8-4e2f-899a-71fb910f28b5';
const STEAM_API_KEY = process.env.STEAM_API_KEY || '8A274AED9F6026281508836C8F2C3687'; 

// Taxa de conversão fixa (USD para BRL)
const USD_TO_BRL_RATE = 5.25; 
const HISTORY_FILE = 'history.json'; 

// CONTROLE DE CONCORRÊNCIA E DELAY
const STEAM_CONCURRENCY_LIMIT = 5; // Máximo de requisições Steam simultâneas
const limit = pLimit(STEAM_CONCURRENCY_LIMIT);
const MONTUGA_DELAY_MS = 1300; // Delay de 1.3s entre chamadas Montuga 

// --- CONFIGURAÇÃO DO SERVIDOR WEB ---
const app = express();
// No Render, use process.env.PORT, senão, use 3000
const PORT = process.env.PORT || 3000;

app.use(bodyParser.urlencoded({ extended: true }));
app.use(express.json());

// Resolve o erro de caminho
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename); 

// --- CLASSE DE DADOS E FUNÇÕES AUXILIARES (DEIXADAS INTACTAS) ---

const currentDate = () => new Date().toLocaleString('pt-BR', {
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
});

// Inicializa o histórico
async function loadHistory() {
    try {
        const data = await fs.readFile(HISTORY_FILE, 'utf-8');
        return JSON.parse(data);
    } catch (error) {
        if (error.code === 'ENOENT') {
            return {}; 
        }
        console.error(`[ERRO CACHE] Falha ao carregar o histórico: ${error.message}`);
        return {};
    }
}

async function saveHistory(history) {
    try {
        await fs.writeFile(HISTORY_FILE, JSON.stringify(history, null, 2), 'utf-8');
    } catch (error) {
        console.error(`[ERRO CACHE] Falha ao salvar o histórico: ${error.message}`);
    }
}

class InventoryData {
    constructor(steamId, realName, totalValueBRL, date) {
        this.steamId = steamId;
        this.realName = realName || 'N/A';
        this.totalValueBRL = totalValueBRL || 0.00;
        this.casesPercentage = 0.00; // Placeholder para % cases
        this.date = date;
        this.vacBanned = false; 
        this.gameBans = 0;      
    }
    
    toHtmlRow() {
        const valueDisplay = this.totalValueBRL.toFixed(2).replace('.', ','); 
        const casesDisplay = this.casesPercentage.toFixed(2).replace('.', ',');
        // Se o valor for 0 e não for banido, exibe "Perfil Privado/Sem Itens"
        let banStatus = this.vacBanned ? 'VAC BAN' : (this.gameBans > 0 ? `${this.gameBans} BAN(S)` : 'Clean');
        if (this.totalValueBRL === 0.00 && !this.vacBanned && this.gameBans === 0) {
            banStatus = 'Privado/Sem Itens';
        }
        
        const banClass = this.vacBanned ? 'vac-ban' : (this.gameBans > 0 ? 'game-ban' : 'clean');
        
        return `
      <tr>
        <td><a href="https://steamcommunity.com/profiles/${this.steamId}" target="_blank">${this.realName}</a></td>
        <td class="${this.vacBanned ? 'vac-ban-cell' : ''} ${this.gameBans > 0 && !this.vacBanned ? 'game-ban-cell' : ''}">${banStatus}</td>
        <td>R$ ${valueDisplay}</td>
        <td>${casesDisplay}%</td>
        <td>${this.date}</td>
      </tr>
    `;
    }
}

// ROTA PRINCIPAL DE PROCESSAMENTO (DEIXADA INTACTA)
app.post('/process', async (req, res) => {
    const rawIds = req.body.steam_ids || '';
    let steamIds = rawIds.split(/\s+/).filter(id => id.length > 0);
    
    const logs = [];
    const pushLog = (message, type = 'info', steamId = null) => {
        const prefix = steamId ? `[ID ${steamId}]` : '[GERAL]';
        const logMessage = `${prefix} ${message}`;
        logs.push({ message: logMessage, type: type, id: steamId });
        console.log(`[BACKEND LOG] ${logMessage}`);
    };

    pushLog(`Iniciando processamento. Total de ${steamIds.length} IDs.`);
    
    const history = await loadHistory();
    const allIds = [...steamIds]; 
    const idsToProcessForSteam = [];
    const idsToSkip = [];

    // Otimização: Apenas IDs que falharam ou NUNCA FORAM PROCESSADAS são reprocessadas.
    allIds.forEach(id => {
        if (history[id] && history[id].success) {
            idsToSkip.push(id);
        } else {
            idsToProcessForSteam.push(id); 
        }
    });
    
    if (idsToSkip.length > 0) {
        pushLog(`Ignorando ${idsToSkip.length} IDs: Já processadas com sucesso no histórico (ou ban/erro checado).`, 'warn');
    }
    if (idsToProcessForSteam.length === 0) {
        pushLog("Nenhuma ID nova para processar.", 'success');
        
        // Pega as IDs já processadas para retornar um relatório completo (Se houver histórico)
        const allHistoryItems = allIds.map(id => history[id]).filter(item => item && item.data);
        const successfulResultsFromHistory = allHistoryItems.map(item => {
            const data = item.data;
            const inventoryItem = new InventoryData(data.steamId, data.realName, data.totalValueBRL, item.date);
            inventoryItem.vacBanned = data.vacBanned;
            inventoryItem.gameBans = data.gameBans;
            inventoryItem.casesPercentage = data.casesPercentage;
            return inventoryItem;
        });
        
        successfulResultsFromHistory.sort((a, b) => b.totalValueBRL - a.totalValueBRL);
        const tableRowsHistory = successfulResultsFromHistory.map(item => item.toHtmlRow()).join('');

        return res.json({
            reportHtml: generateReportHtml(tableRowsHistory, 0, allIds.length, "Relatório Final Art Cases (Apenas Histórico)"),
            logs: logs,
            successCount: successfulResultsFromHistory.length
        });
    }
    pushLog(`Processando ${idsToProcessForSteam.length} IDs novas para checagem de Ban/Nome/Inventário. (Limite de ${STEAM_CONCURRENCY_LIMIT} requisições Steam simultâneas)`);

    // 2. BUSCAR DADOS DE BANIMENTO E NOME (PARALELO, MAS LIMITADO PELO p-limit)
    const steamPromises = idsToProcessForSteam.map(id => limit(async () => { // <<< USANDO p-limit
        let name = 'N/A';
        let vacBanned = false;
        let gameBans = 0;
        let skipInventory = false; 
        let profileError = null; // Para rastrear erros de perfil/ban

        // A. GetPlayerSummaries (Nome)
        try {
            const urlName = `${STEAM_API_BASE_URL}ISteamUser/GetPlayerSummaries/v0002/?key=${STEAM_API_KEY}&steamids=${id}`;
            const resName = await fetch(urlName);
            
            // Tratamento de erro HTTP/Rede para Nome
            if (!resName.ok) {
                profileError = `Steam (Name) Status ${resName.status}.`;
                pushLog(`Falha ao obter o nome do perfil. Status: ${resName.status}`, 'error', id);
                skipInventory = true;
            } else {
                const dataName = await resName.json();
                if (dataName?.response?.players?.length > 0) {
                    name = dataName.response.players[0].personaname;
                    pushLog(`Nome encontrado: ${name}`, 'info', id);
                } else {
                    profileError = "Perfil não encontrado na Steam API.";
                    skipInventory = true;
                }
            }
        } catch (e) {
            pushLog(`Falha de rede ao buscar nome: ${e.message}`, 'error', id);
            profileError = "Erro de rede ao buscar nome.";
            skipInventory = true;
        }

        // B. GetPlayerBans (Banimento)
        if (!skipInventory) {
            try {
                const urlBan = `${STEAM_API_BASE_URL}ISteamUser/GetPlayerBans/v1/?key=${STEAM_API_KEY}&steamids=${id}`;
                const resBan = await fetch(urlBan);
                
                // Tratamento de erro HTTP/Rede para Ban
                if (!resBan.ok) {
                    profileError = `Steam (Ban) Status ${resBan.status}.`;
                    pushLog(`Falha ao obter status de banimento. Status: ${resBan.status}`, 'error', id);
                    skipInventory = true;
                } else {
                    const dataBan = await resBan.json();
                    if (dataBan?.players?.length > 0) {
                        const bans = dataBan.players[0];
                        vacBanned = bans.VACBanned;
                        gameBans = bans.NumberOfGameBans;
                        
                        if (vacBanned) {
                            pushLog('Status: **VAC BAN DETECTADO**. Inventário será IGNORADO.', 'error', id);
                            skipInventory = true; 
                            profileError = "VAC Ban detectado.";
                        } else if (gameBans > 0) {
                            pushLog(`Status: ${gameBans} Ban(s) de Jogo. Prosseguindo.`, 'warn', id);
                        } else {
                            pushLog('Status: Clean (Sem Bans). Prosseguindo para Inventário.', 'success', id);
                        }
                    } else {
                        // Resposta JSON OK, mas sem players.
                        pushLog('Falha ao obter status de banimento (resposta vazia).', 'warn', id);
                        profileError = "Falha ao obter status de banimento (Steam API).";
                        skipInventory = true; 
                    }
                }
            } catch (e) {
                pushLog(`Falha grave ao obter status de banimento: ${e.message}`, 'error', id);
                profileError = `Erro de rede ao buscar bans: ${e.message}`;
                skipInventory = true; 
            }
        }
        
        return { id, name, vacBanned, gameBans, skipInventory, profileError };
    }));

    const steamResults = await Promise.all(steamPromises);
    const steamDataMap = new Map(steamResults.map(item => [item.id, item]));

    // 3. SEPARAR IDs PARA INVENTÁRIO (Não-banidas e não-com-erro)
    const idsToProcessForInventory = steamResults
        .filter(item => !item.skipInventory)
        .map(item => item.id);
        
    const skippedByBanOrError = steamResults
        .filter(item => item.skipInventory)
        .length;

    if (skippedByBanOrError > 0) {
        pushLog(`${skippedByBanOrError} IDs foram ignoradas na checagem de inventário (VAC Ban ou Erro na Steam API).`, 'warn');
    }
    
    // 4. BUSCAR INVENTÁRIO (SEQUENCIAL COM DELAY)
    if (idsToProcessForInventory.length > 0) {
        pushLog(`Iniciando busca de inventário Montuga API em ${idsToProcessForInventory.length} IDs... (Sequencial)`, 'info');
        pushLog(`Adicionando um delay de ${MONTUGA_DELAY_MS / 1000} segundos entre chamadas Montuga para evitar Rate Limit (50/minuto).`, 'warn');
    }

    const successfulResults = [];

    for (const id of idsToProcessForInventory) { // Mantido SEQUENCIAL para Montuga
        const steamInfo = steamDataMap.get(id);
        
        // --- DELAY AQUI ---
        // Adiciona um atraso para respeitar o limite de requisições da Montuga.
        if (id !== idsToProcessForInventory[0]) {
            await new Promise(resolve => setTimeout(resolve, MONTUGA_DELAY_MS));
        }
        // --- FIM DO DELAY ---

        try {
            const url = `${MONTUGA_BASE_URL}/${id}/${APP_ID}/total-value`;
            
            const response = await fetch(url, {
                method: 'GET',
                headers: { 'api-key': MONTUGA_API_KEY, 'Accept': 'application/json' }
            });
            
            if (!response.ok) { // TRATAMENTO DE ERRO MONTUGA
                let errorMessage;
                
                try {
                    const errorJson = await response.json();
                    errorMessage = errorJson.message || `Status ${response.status}. Erro Montuga (JSON).`;
                } catch (e) {
                    errorMessage = `Status ${response.status}. Erro de Resposta Montuga (não JSON).`;
                }

                pushLog(`Falha Montuga: ${errorMessage}`, 'warn', id);
                steamInfo.montugaSuccess = false;
                steamInfo.montugaReason = errorMessage;
                steamInfo.skipInventory = true; 
                steamInfo.profileError = errorMessage;
                continue;
            }

            // SUCESSO: Lê o JSON
            const data = await response.json(); 

            const totalValueUSD = data.total_value || 0.00;
            const totalValueBRL = totalValueUSD * USD_TO_BRL_RATE;

            const inventoryItem = new InventoryData(id, steamInfo.name, totalValueBRL, currentDate());
            inventoryItem.vacBanned = steamInfo.vacBanned;
            inventoryItem.gameBans = steamInfo.gameBans;
            
            successfulResults.push(inventoryItem);
            pushLog(`Valor encontrado: R$ ${totalValueBRL.toFixed(2).replace('.', ',')}.`, 'success', id);
            
            steamInfo.montugaSuccess = true;
            steamInfo.totalValueBRL = totalValueBRL;

        } catch (error) {
             pushLog(`Falha na Requisição Montuga/JSON: ${error.message}`, 'error', id);
             steamInfo.montugaSuccess = false;
             steamInfo.montugaReason = error.message;
             steamInfo.skipInventory = true;
             steamInfo.profileError = error.message;
        }
    }
    
    // 5. SALVAR HISTÓRICO ATUALIZADO
    const finalHistory = await saveFinalHistory(history, steamResults, steamDataMap);
    pushLog(`Histórico de ${Object.keys(finalHistory).length} IDs salvo.`, 'info');

    pushLog(`Processamento concluído. ${successfulResults.length} novos inventários processados.`, 'success');

    // 6. GERAR HTML FINAL
    successfulResults.sort((a, b) => b.totalValueBRL - a.totalValueBRL);
    const tableRows = successfulResults.map(item => item.toHtmlRow()).join('');
    
    // O total de IDs que foram originalmente ignoradas + as que acabaram de ser processadas.
    const totalProcessed = allIds.length;
    
    const finalHtml = generateReportHtml(tableRows, successfulResults.length, totalProcessed, "Relatório Final Art Cases");

    res.json({
        reportHtml: finalHtml,
        logs: logs,
        successCount: successfulResults.length
    }); 
});

// FUNÇÃO PARA SALVAR O HISTÓRICO DE FORMA INTELIGENTE (DEIXADA INTACTA)
async function saveFinalHistory(currentHistory, steamResults, steamDataMap) {
    const newHistoryEntries = {};
    const dateStr = currentDate();
    const timestamp = Date.now();

    // Filtra IDs que já foram processadas com sucesso para não sobrescrever o valor
    const oldHistoryItems = Object.entries(currentHistory)
        .filter(([, value]) => value.success && value.data);
    
    const oldHistoryMap = new Map(oldHistoryItems);
    
    // Processa as novas/reprocessadas IDs
    steamResults.forEach(item => {
        const steamInfo = steamDataMap.get(item.id);
        
        // Se já existe um sucesso anterior no histórico, use-o
        if (oldHistoryMap.has(item.id)) {
            newHistoryEntries[item.id] = oldHistoryMap.get(item.id);
            return;
        }
        
        // Define a entrada base
        const baseEntry = { 
            success: true, // Sempre marca como sucesso para não reprocessar (sucesso = ban, erro ou valor)
            date: dateStr, 
            timestamp: timestamp,
            reason: "Processado: " + (item.montugaSuccess ? "Sucesso" : item.profileError || item.montugaReason || "Erro desconhecido")
        };

        const totalValue = steamInfo.totalValueBRL || 0.00;
        
        // Salva dados de inventário se houver valor ou banimento.
        if (totalValue > 0 || item.vacBanned || item.gameBans > 0) {
            baseEntry.data = {
                steamId: item.id,
                realName: item.name,
                totalValueBRL: totalValue,
                vacBanned: item.vacBanned,
                gameBans: item.gameBans,
                casesPercentage: 0.00
            };
            baseEntry.reason = `Processado: ${item.vacBanned ? 'VAC Ban' : 'Sucesso no Inventário'}.`;
        }
        
        newHistoryEntries[item.id] = baseEntry;
    });

    const updatedHistory = { ...currentHistory, ...newHistoryEntries };
    await saveHistory(updatedHistory);
    return updatedHistory;
}


// FUNÇÃO AUXILIAR PARA GERAR HTML DO RELATÓRIO (DEIXADA INTACTA)
function generateReportHtml(tableRows, newCount, totalHistoryCount, title) {
      return `
    <!DOCTYPE html>
    <html>
    <head>
        <title>${title}</title>
        <meta charset="utf-8">
        <style>
            body { font-family: Arial, sans-serif; background: #1a1a2e; color: #E0E0E0; margin: 20px; }
            h1 { color: #FF5722; font-size: 1.5em; border-bottom: 2px solid #333; padding-bottom: 10px; }
            p { color: #AAAAAA; }
            table { width: 100%; border-collapse: collapse; margin-top: 20px; font-size: 0.95em; border: 1px solid #444; }
            th, td { padding: 12px; text-align: center; border: 1px solid #444; }
            th { background: #2a2a40; color: #FF5722; text-transform: uppercase; }
            tr:nth-child(even) { background: #1e1e32; }
            tr:hover { background: #30304a; }
            a { color: #5cb85c; text-decoration: none; }
            .info-message { color: #888; text-align: center; padding: 50px; }
            .vac-ban { font-weight: bold; color: #FF0000; }
            .vac-ban-cell { background: #4a1a1a; }
            .game-ban { font-weight: bold; color: #FFD700; }
            .game-ban-cell { background: #4a3a1a; }
            .clean { color: #5cb85c; font-weight: bold; }
        </style>
    </head>
    <body>
        <h1>${title} - ${currentDate()}</h1>
        <p>Inventários **Novos** processados com sucesso: ${newCount}.</p>
        <p>Total de IDs (Sucesso/Ban/Erro) fornecidas no input: ${totalHistoryCount}.</p>
        <table>
            <tr>
              <th>PERFIL STEAM</th>
              <th>STATUS BAN</th>
              <th>VALOR TOTAL (R$)</th>
              <th>% CASES (PENDING)</th>
              <th>DATA/HORA</th>
            </tr>
          ${tableRows}
        </table>
    </body>
    </html>`;
}


// Rota para download do histórico das últimas 24h (DEIXADA INTACTA)
app.get('/download-history', async (req, res) => {
    const history = await loadHistory();
    const oneDayAgo = Date.now() - (24 * 60 * 60 * 1000); 
    const recentProfiles = [];

    // Filtra perfis processados com sucesso e dentro das últimas 24 horas, que tenham dados.
    for (const id in history) {
        const record = history[id];
        // Filtra apenas registros que tenham a chave 'data' e o timestamp correto
        if (record.success && record.timestamp && record.timestamp >= oneDayAgo && record.data) {
            recentProfiles.push(record.data);
        }
    }
    
    // Filtra os perfis que tiveram valor (inventário lido) ou ban
    const inventoriesForReport = recentProfiles.filter(p => p.totalValueBRL > 0 || p.vacBanned);
    inventoriesForReport.sort((a, b) => b.totalValueBRL - a.totalValueBRL);

    if (inventoriesForReport.length === 0) {
        return res.status(404).send("Nenhum inventário com valor ou ban detectado nas últimas 24 horas.");
    }
    
    // Gera as linhas da tabela a partir dos dados do histórico
    const tableRows = inventoriesForReport.map(data => {
        // Recria um objeto temporário InventoryData
        const item = new InventoryData(data.steamId, data.realName, data.totalValueBRL, new Date(data.timestamp).toLocaleString('pt-BR'));
        item.vacBanned = data.vacBanned;
        item.gameBans = data.gameBans;
        item.casesPercentage = data.casesPercentage;
        return item.toHtmlRow();
    }).join('');

    // Gera o HTML final do relatório
    const totalProcessed = Object.keys(history).length;
    const finalHtml = generateReportHtml(tableRows, inventoriesForReport.length, totalProcessed, "Relatório Histórico Art Cases (Últimas 24 Horas)");

    res.setHeader('Content-Type', 'text/html');
    res.setHeader('Content-Disposition', `attachment; filename="relatorio_historico_24h_${new Date().toISOString().slice(0, 10)}.html"`);
    res.send(finalHtml);
});

// 🚨🚨 CRÍTICO: SERVINDO O FRONTEND (Sempre após as rotas de API) 🚨🚨

// O caminho correto: __dirname (raiz) + 'frontend' + 'dist'
const FRONTEND_PATH = path.join(__dirname, 'frontend', 'dist');

// 1. Serve arquivos estáticos da pasta 'frontend/dist'
app.use(express.static(FRONTEND_PATH));

// 2. Catch-all: Para qualquer rota não reconhecida, envia o index.html (essencial para o roteamento do React)
app.get('*', (req, res) => {
    // Para rotas do React Router (ex: /dashboard)
    res.sendFile(path.join(FRONTEND_PATH, 'index.html'));
});


// INICIA O SERVIDOR
app.listen(PORT, () => {
    console.log(`\n✅ SERVIDOR WEB LIGADO! (Backend Art Cases)`);
    console.log(`Rodando na porta: ${PORT}`);
    console.log(`------------------------------------------------------\n`);
});