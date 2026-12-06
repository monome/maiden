import { thunk } from 'redux-thunk';
import { createStore, applyMiddleware, compose } from 'redux';
import rootReducer from './reducers';
import { history, LOCATION_CHANGE } from './router';
import { createEditorSessionMiddleware } from './editor-session';

const composeEnhancers = window.__REDUX_DEVTOOLS_EXTENSION_COMPOSE__ || compose;

const store = createStore(
  rootReducer,
  composeEnhancers(applyMiddleware(thunk, createEditorSessionMiddleware())),
);

history.listen((location, action) => {
  store.dispatch({
    type: LOCATION_CHANGE,
    payload: { location, action },
  });
});

export { history };
export default store;
