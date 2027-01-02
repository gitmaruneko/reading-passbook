import {driveCoverId,onlineCover} from './sheets.mjs';

const sample = {isbn:'9789862342503',title:'窗邊的自然課',authors:'示範作者',price:'320',currency:'TWD'};

export function demoBooks() {
  return [
    {id:'demo-1',title:'湖濱散記',price:'350',currency:'TWD',origin:'自購',format:'實體書',readers:['我'],adultCategory:'人文',reading:'已讀完',finishedDate:'2026-12-18'},
    {id:'demo-2',title:'小王子',price:'280',currency:'TWD',origin:'圖書館',format:'實體書',readers:['孩子'],childCategory:'故事',reading:'已讀完',finishedDate:'2026-12-06'},
    {id:'demo-3',title:'祕密花園',price:'240',currency:'TWD',origin:'自購',format:'電子書',readers:['我','孩子'],adultCategory:'人文',childCategory:'故事',reading:'尚未讀完'}
  ];
}

export function createDemo(window,document) {
  const $ = id => document.getElementById(id);
  let books = demoBooks(), familyMode = false;

  return {
    demo:sample,driveCoverId,onlineCover,
    start({show}) {
      for (const id of ['backup','importBackup','titleMode','photoCoverActions','onlineCoverField']) $(id).hidden = true;
      for (const id of ['tools','recentBooks','journalLedger','readerTotalsNote']) $(id).hidden = false;
      $('camera').textContent = '模擬掃描 ISBN';
      $('logout').textContent = '結束示範';
      $('logout').onclick = () => window.location.assign('/');
      $('readingYear').value = books[0].finishedDate.slice(0,4);
      show(books,familyMode);
    },
    load:() => books,
    get familyMode() { return familyMode; },
    setFamilyMode(enabled) { familyMode = enabled; return familyMode; },
    save(book) {
      const record = {...book,cover:''};
      books = books.some(item => item.id === record.id)
        ? books.map(item => item.id === record.id ? record : item)
        : [record,...books];
      return record;
    },
    remove(book) {
      books = books.filter(item => item.id !== book.id);
    }
  };
}
